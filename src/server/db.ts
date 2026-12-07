/* The one seam between the API and Postgres. Two drivers sit behind it:
   - PGlite: real Postgres compiled to WebAssembly, used by `make demo` so the
     project runs with nothing installed.
   - postgres.js: any Postgres over the network (Supabase, Neon, Docker, RDS),
     used whenever DATABASE_URL is set and by the Cloudflare deploy.
   Both get the same SQL. Rows come back with timestamps as ISO strings and
   dates as YYYY-MM-DD, so the API never sees a driver-specific type. */

export type Row = Record<string, unknown>;

export interface Db {
  query<T = Row>(text: string, params?: unknown[]): Promise<T[]>;
  /** Runs fn inside BEGIN/COMMIT; any throw rolls the whole thing back. */
  tx<T>(fn: (q: Db["query"]) => Promise<T>): Promise<T>;
  /** Runs a multi-statement script (migrations, seed) in one transaction. */
  exec(sql: string): Promise<void>;
  close(): Promise<void>;
  /** Runs fn while holding a database-wide lock, so two servers starting together cannot both migrate. Optional: PGlite has one user. */
  withLock?<T>(fn: () => Promise<T>): Promise<T>;
}

/* Normalise driver output: Date -> ISO string, numeric strings -> numbers. */
const NUMERIC = new Set(["reach", "effort_days", "score", "value", "impact", "confidence", "results", "rank"]);
export function clean<T>(rows: Row[]): T[] {
  return rows.map((r) => {
    const o: Row = {};
    for (const [k, v] of Object.entries(r)) {
      if (v instanceof Date) o[k] = k === "date" || k.endsWith("_date") ? v.toISOString().slice(0, 10) : v.toISOString();
      else if (NUMERIC.has(k) && v != null) o[k] = Number(v);
      else o[k] = v;
    }
    return o as T;
  });
}

export async function pglite(dataDir?: string): Promise<Db> {
  const { PGlite } = await import("@electric-sql/pglite");
  // A small host (the free Render plan): Postgres keeps its caches short. Queries get slower, not wrong.
  const small = process.env.PUBLIC_DEMO === "1" ? { startParams: [...(PGlite as unknown as { defaultStartParams: string[] }).defaultStartParams, "-c", "shared_buffers=16MB", "-c", "temp_buffers=1MB", "-c", "work_mem=2MB", "-c", "maintenance_work_mem=8MB", "-c", "wal_buffers=1MB"] } : {};
  const pg = new PGlite(dataDir, small);
  await pg.exec("SET TIME ZONE 'UTC'");
  const query = async <T>(text: string, params: unknown[] = []) => clean<T>((await pg.query<Row>(text, params)).rows);
  return {
    query,
    tx: (fn) => pg.transaction(async (t) => fn(async <T>(text: string, params: unknown[] = []) => clean<T>((await t.query<Row>(text, params)).rows))),
    exec: async (sql) => { await pg.transaction(async (t) => { await t.exec(sql); }); },
    close: () => pg.close(),
  };
}

export const QUERY_LIMIT_MS = 20_000;
/** Rejects with a plain message when `p` has not settled within `ms`; the timer never outlives the promise. */
export function withLimit<T>(p: Promise<T>, ms: number = QUERY_LIMIT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error(`The database did not answer within ${Math.round(ms / 1000)} seconds.`)), ms); });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

/** Gives `open` at most `ms` to produce a database. If the time runs out first the caller gets an error, and a database that
    connects after that is closed, so a slow start never leaves a stray pool open. */
export function openWithin(open: Promise<Db>, ms: number, message: string): Promise<Db> {
  let timer: ReturnType<typeof setTimeout>;
  let lost = false;
  const late = new Promise<never>((_, rej) => { timer = setTimeout(() => { lost = true; rej(new Error(message)); }, ms); timer.unref?.(); });
  open.then((d) => { if (lost) d.close().catch(() => {}); }, () => {}); // a failure after the race was lost is already reported through the result
  return Promise.race([open, late]).finally(() => clearTimeout(timer));
}

/** Runs at most `n` tasks at once; the rest wait their turn in order. */
export function slots(n: number) {
  let busy = 0;
  const waiting: (() => void)[] = [];
  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (busy >= n) await new Promise<void>((r) => waiting.push(r));
    else busy++;
    try { return await task(); } finally { const next = waiting.shift(); if (next) next(); else busy--; }
  };
}

export async function postgresJs(url: string, opts: { max?: number; limitMs?: number } = {}): Promise<Db> {
  const { default: postgres } = await import("postgres");
  // prepare:false keeps it compatible with transaction-mode poolers (Supabase pooler, Hyperdrive).
  const sql = postgres(url, { prepare: false, max: opts.max ?? 5, connect_timeout: 10,
    // A free host sleeps and wakes: connections left open across a sleep are dead but look alive, and a query on one waits for minutes.
    // So idle connections are dropped after 10 s, none lives past 10 minutes, and TCP keep-alive probes every 30 s.
    idle_timeout: 10, max_lifetime: 600, keep_alive: 30,
    connection: { TimeZone: "UTC" }, types: { date: { to: 1082, from: [1082], serialize: (x: string) => x, parse: (x: string) => x } } });
  // Nothing waits on the database for more than 20 s (opts.limitMs): a stuck query fails with a plain message instead of hanging the request.
  const ms = opts.limitMs ?? QUERY_LIMIT_MS;
  // No more queries in flight than connections. With one more, postgres.js pipelines it onto a busy connection, and through the
  // Supabase transaction pooler a pipelined query stalls: /api/state hung 20 s for a signed-in user once the members lookup had left
  // one connection open (2026-12-07; reproduced locally, 15 s stall pipelined, 357 ms not). Waiting for a slot counts toward the limit.
  const gate = slots(opts.max ?? 5);
  const limit = <T>(p: () => Promise<T>): Promise<T> => withLimit(gate(p), ms);
  const query = async <T>(text: string, params: unknown[] = []) => clean<T>(await limit(() => sql.unsafe<Row[]>(text, params as never[])));
  return {
    query,
    tx: (fn) => limit(() => sql.begin(async (t) => fn(async <T>(text: string, params: unknown[] = []) => clean<T>(await t.unsafe<Row[]>(text, params as never[]))))) as Promise<never>,
    exec: async (script) => { await limit(() => sql.begin(async (t) => { await t.unsafe(script); })); },
    close: () => sql.end({ timeout: 5 }),
    // A transaction-level lock: held by one open transaction (safe behind transaction-mode poolers), released at commit.
    withLock: <T>(fn: () => Promise<T>) => sql.begin(async (t) => {
      await t.unsafe("SELECT pg_advisory_xact_lock(727274)");
      return fn();
    }) as Promise<T>,
  };
}

/* ------------------------------------------------------------- migrations */

/** Applies each migration once, in order, recording it in schema_migrations. */
export async function migrate(db: Db, files: { name: string; sql: string }[]) {
  return db.withLock ? db.withLock(() => applyMigrations(db, files)) : applyMigrations(db, files);
}

async function applyMigrations(db: Db, files: { name: string; sql: string }[]) {
  await db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
  const done = new Set((await db.query<{ name: string }>("SELECT name FROM schema_migrations")).map((r) => r.name));
  for (const f of [...files].sort((a, b) => a.name.localeCompare(b.name))) {
    if (done.has(f.name)) continue;
    await db.exec(`${f.sql}\nINSERT INTO schema_migrations (name) VALUES ('${f.name.replace(/'/g, "''")}');`);
  }
}
