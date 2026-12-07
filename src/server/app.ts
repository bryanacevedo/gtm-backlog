/* gtm-backlog API. Runtime-agnostic: the same Hono app runs under Node
   (src/server/node.ts, local and Docker) and on Cloudflare (src/server/worker.ts).
   Every write re-checks the rules in shared/domain.ts, runs in one transaction
   and records an event, so the activity feed is the audit trail. The schema
   enforces the same rules a second time (migrations/0001_init.sql). */

import { Hono, type Context } from "hono";
import type { Db } from "./db.ts";
import { safeEqual } from "./safe.ts";
import {
  REAL_TOUCHES, TOUCHES, canLogResults, vocabFor, label, moveError, validateInputs,
  type EventRow, type Item, type ShipLogEntry, type Stage,
} from "../shared/domain.ts";
import { DEFAULT_ACCENT, LIST_KEYS, accentError, checkList, checkPhoto, checkSetting, normalizeHex, SETTING_KEYS, type ListKey, type SettingKey, type Settings } from "../shared/settings.ts";
import { DEFAULT_MODEL, PROMPT_VERSION, PROPOSAL_COLS, loadExamples, makeClient, proposeWithClaude, saveProposal, standIn, type ScoringClient } from "./scoring.ts";
import type { Proposal } from "../shared/scoring.ts";
import { CHECK_SQL } from "../shared/checks.ts";
import { ALLOWED_WORDS, MAX_FILES_PER_CARD, MAX_FILE_BYTES, MAX_TOTAL_BYTES, cleanName, isInline, nameFor, sniff, type Attachment } from "../shared/attachments.ts";
import type { BlobStore } from "./files.ts";
import { kindWord, parseWorkLink, readPullRequest, type WorkLink } from "../shared/work.ts";
import { canAct, triageFieldError, type Access, type Act } from "../shared/roles.ts";
import { cleanPicture } from "./auth.ts";
import { newMemberKey } from "./keys.ts";

/** Which data space a request reaches, decided by the caller's credentials and nothing the request names. */
export interface Space {
  db: Db;
  demo: boolean;
  /** When set, writes are logged under this name and the x-actor header is ignored (a signed-in user). */
  actor?: string;
  /** The signed-in person's Google address (real space only). A photo is stored under it, so it is never taken from the request. */
  email?: string;
  /** Put in front of a name the caller supplies (scripts), so it cannot pass for a signed-in person. */
  actorPrefix?: string;
  /** Real space only. Undefined: roles are not applied (a single database, or the demo). Null: signed in, and not a member. */
  access?: Access | null;
  /** Merged into the meta of /api/state (who is signed in, which space, what the header may offer). */
  meta?: Record<string, unknown>;
}
export interface AppConfig {
  writeKey?: string;
  demo: boolean;
  /** The accent used when a space has none stored (the ACCENT variable). Ignored unless it passes the same checks as a setting. */
  accent?: string;
  /** GITHUB_TOKEN: raises the limit when a pasted pull request is looked up on GitHub. Real space only, never logged. */
  githubToken?: string;
  /** How long the settings read is kept, in ms (default 5000; 0 turns the cache off). Every write drops it at once. */
  settingsTtlMs?: number;
  /** ANTHROPIC_API_KEY: turns on proposed scores in the real space. Never sent to the demo, never logged. */
  anthropicKey?: string;
  /** Replaceable in tests: the model client for proposed scores, and the model's name. */
  scoring?: { client?: ScoringClient; model?: string };
  /** Where attachment bytes live (R2 on the Worker, a folder on Node). Real space only; unset turns attachments off. */
  files?: BlobStore;
  /** Replaceable in tests. */
  fetch?: typeof fetch;
  /** Hosted mode: choose the space per request (or answer with a Response, such as a refusal). */
  resolve?: (c: Context) => Promise<Space | Response>;
}
type Ctx = { Variables: { actor: string; space: Space } };

const ITEM_COLS = `id, title, problem, team, requester, touches, link, stage::text AS stage, owner, impact, reach, confidence,
  effort_days, scored_at, scored_by, system_url, target_date::text AS target_date, decision_note, merged_into, live_at,
  created_at, updated_at, stage_changed_at`;

const WORK_COLS = "id, item_id, kind, url, title, state, meta, created_at, created_by";
const ATT_COLS = "id, item_id, name, content_type, size, created_at, created_by";
const LOG_COLS = "id, item_id, date::text AS date, metric, value, unit, note, source_url, created_at";

const SLOW_STATE_MS = 2000;
/** A short label for a query in Server-Timing: the table it reads. */
const spanName = (sql: string) => /\bFROM\s+(\w+)/i.exec(sql)?.[1] ?? "query";

const newId = (p: string) => `${p}_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
const isUrl = (s: unknown) => typeof s === "string" && /^https?:\/\/\S+$/.test(s);
const text = (s: unknown) => (typeof s === "string" ? s.trim() : "");
const bad = (msg: string, status: 400 | 401 | 403 | 404 | 409 | 411 | 413 | 415 | 503 = 400) => Response.json({ error: msg }, { status });

export function createApp(getDb: () => Db | Promise<Db>, cfg: AppConfig) {
  const app = new Hono<Ctx>();
  const dbOf = (c: Context<Ctx>) => c.get("space").db;

  const one = async (q: Db["query"], id: string) =>
    (await q<Item>(`SELECT ${ITEM_COLS} FROM items WHERE id = $1`, [id]))[0] ?? null;
  const event = (q: Db["query"], item: string | null, actor: string, kind: EventRow["kind"], detail: string, memberId: string | null) =>
    q("INSERT INTO events (id, item_id, actor, kind, detail, member_id) VALUES ($1, $2, $3, $4, $5, $6)", [newId("ev"), item, actor, kind, detail, memberId]);
  const memberOf = (c: Context<Ctx>) => c.get("space").access?.id ?? null;
  /** Null when the write may proceed. The demo, and a database that is not the hosted real space, are not asked. */
  const refuseAct = (c: Context<Ctx>, act: Act, item?: { owner: string | null; team: string; stage?: Stage }) => {
    const space = c.get("space");
    if (space.demo || space.access === undefined) return null;
    if (!space.access) return bad("You are not a member of this backlog.", 403);
    const why = canAct(space.access, act, item);
    return why ? bad(why, 403) : null;
  };

  /** Stored settings over the install's defaults. */
  const defaultAccent = (() => {
    const hex = normalizeHex(cfg.accent);
    if (cfg.accent?.trim() && (!hex || accentError(hex))) console.warn("ACCENT is ignored: it must be a six-digit colour that white text can be read on (contrast 4.5 to 1 or better).");
    return hex && !accentError(hex) ? hex : DEFAULT_ACCENT;
  })();
  /* One read of the settings table serves both the settings and the photos (they are rows of it), and is kept for a few
     seconds per database so a page load costs fewer round trips. Every write to settings or user_photos drops it at once. */
  const ttl = cfg.settingsTtlMs ?? 5000;
  const cache = new WeakMap<Db, { at: number; rows: Promise<{ key: string; val: unknown }[]> }>();
  // `value` is aliased: db.clean() turns any column called value into a number (the ship log's), and a setting is JSON.
  type SettingRow = { key: string; val: unknown };
  const settingRows = (q: Db["query"], db: Db): Promise<SettingRow[]> => {
    const hit = cache.get(db);
    if (hit && Date.now() - hit.at < ttl) return hit.rows;
    const rows = q<{ key: string; val: unknown }>("SELECT key, value AS val FROM settings");
    if (ttl > 0) {
      const entry = { at: Date.now(), rows };
      cache.set(db, entry);
      rows.catch(() => { if (cache.get(db) === entry) cache.delete(db); });
    }
    return rows;
  };
  const dropSettings = (db: Db) => { cache.delete(db); };
  const readSettings = async (db: Db, rows: Promise<SettingRow[]> = settingRows(db.query.bind(db), db)): Promise<Settings> => {
    const stored = Object.fromEntries((await rows).map((r) => [r.key, r.val]));
    const accent = normalizeHex(stored.accent);
    const obj = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? v : {});
    const list = (k: ListKey) => (Array.isArray(stored[k]) && (stored[k] as unknown[]).every((x) => typeof x === "string") ? { [k]: stored[k] as string[] } : {});
    return { accent: accent && !accentError(accent) ? accent : defaultAccent, team_colors: obj(stored.team_colors) as Record<string, string>, team_glyphs: obj(stored.team_glyphs) as Record<string, string | null>, ...list("domains"), ...list("touches") };
  };

  /** Uploaded photos by person's name. The addresses they are stored under never leave the server. */
  const readPhotos = async (db: Db, rows: Promise<SettingRow[]> = settingRows(db.query.bind(db), db)): Promise<Record<string, string>> => {
    const row = (await rows).find((r) => r.key === "user_photos");
    const val = row?.val as Record<string, { name?: unknown; photo?: unknown }> | null | undefined;
    const out: Record<string, string> = {};
    if (val && typeof val === "object") for (const v of Object.values(val)) if (v && typeof v.name === "string" && typeof v.photo === "string" && "value" in checkPhoto(v.photo)) out[v.name] = v.photo;
    return out;
  };

  /** The touches a card may carry: the demo's fixed five; in the real space the stored list (else the starting one) plus any value a card
      already carries, so editing a card never drops what it had. */
  const touchList = async (db: Db, demo: boolean): Promise<string[]> => {
    if (demo) return [...TOUCHES];
    const stored = (await readSettings(db)).touches ?? [...REAL_TOUCHES];
    const used = await db.query<{ t: string }>("SELECT DISTINCT unnest(touches) AS t FROM items");
    return [...new Set([...stored, ...used.map((r) => r.t)])];
  };

  /* ------------------------------------------------------ proposed scores */

  const scoringClient: ScoringClient | null = cfg.scoring?.client ?? (cfg.anthropicKey ? makeClient(cfg.anthropicKey) : null);
  const scoringModel = cfg.scoring?.model ?? DEFAULT_MODEL;
  const inflight = new Map<string, Promise<{ proposal: Proposal | null; error?: string }>>();
  const latestOpen = async (q: Db["query"], itemId: string) =>
    (await q<Proposal>(`SELECT ${PROPOSAL_COLS} FROM score_proposals WHERE item_id = $1 AND resolved_at IS NULL ORDER BY created_at DESC LIMIT 1`, [itemId]))[0] ?? null;

  /** The open proposal for a request in triage, made now if there is none. The demo gets a stand-in (no call); the real space gets
      the model, or nothing when no key is set. One request at a time per item, so two screens cannot pay twice. */
  const ensureProposal = (db: Db, item: Item, demo: boolean): Promise<{ proposal: Proposal | null; error?: string }> => {
    const key = `${demo ? "d" : "r"}:${item.id}`;
    const going = inflight.get(key);
    if (going) return going;
    const job = (async () => {
      const have = await latestOpen(db.query.bind(db), item.id);
      if (have) return { proposal: have };
      if (demo) {
        const proposal = await saveProposal(db, item.id, { drafted: standIn(item), source: "stand-in", model: "stand-in", examples: 0 });
        return { proposal };
      }
      if (!scoringClient) return { proposal: null, error: "Proposed scores are not set up on this server." };
      try {
        const examples = await loadExamples(db, item.id);
        const made = await proposeWithClaude(scoringClient, item, examples, scoringModel);
        const proposal = await saveProposal(db, item.id, { drafted: made.drafted, source: "claude", model: made.model, examples: examples.length });
        return { proposal };
      } catch (e) {
        console.error("Proposed scores failed:", (e as Error).message);
        return { proposal: null, error: "Could not propose scores for this request. Set them by hand." };
      }
    })().finally(() => inflight.delete(key));
    inflight.set(key, job);
    return job;
  };

  /* ---------------------------------------------------------- write gate */

  app.use("/api/*", async (c, next) => {
    const space = cfg.resolve ? await cfg.resolve(c) : { db: await getDb(), demo: cfg.demo };
    if (space instanceof Response) return space;
    c.set("space", space);
    if (c.req.method !== "GET") {
      if (!cfg.resolve && cfg.writeKey && !safeEqual(c.req.header("x-write-key") ?? "", cfg.writeKey))
        return bad("This backlog needs the team write key to make changes.", 401);
      const given = decodeURIComponent(c.req.header("x-actor") ?? "").trim();
      const actor = space.actor ?? (given ? (space.actorPrefix ?? "") + given : "");
      if (!actor) return bad("Tell the backlog who you are before making changes.");
      c.set("actor", actor.slice(0, 60));
    }
    await next();
  });

  app.onError((err) => {
    console.error(err);
    const msg = String((err as Error).message ?? "");
    if (msg.includes("live_needs_system")) return bad("Add the link to the shipped system before marking it live.", 409);
    if (msg.includes("closed_needs_reason")) return bad("Say why before declining or retiring it.", 409);
    return bad("Something went wrong saving that. Nothing was changed; try again.", 400);
  });

  /* ---------------------------------------------------------------- read */

  app.get("/api/state", async (c) => {
    const db = dbOf(c);
    // Count and time every query this request makes, so Server-Timing shows where a slow load went.
    const t0 = performance.now();
    const spans: { name: string; ms: number }[] = [];
    const q: Db["query"] = async (text, params) => {
      const t = performance.now();
      try { return await db.query(text, params); } finally { spans.push({ name: spanName(text), ms: performance.now() - t }); }
    };
    const rows = settingRows(q, db);
    // All reads at once: items, ship log, events, work links, and the one settings read (settings and photos share it).
    const demo = c.get("space").demo;
    const [items, shipLog, events, workLinks, settings, photos, attachments] = await Promise.all([
      q<Item>(`SELECT ${ITEM_COLS} FROM items`),
      q<ShipLogEntry>(`SELECT ${LOG_COLS} FROM ship_log ORDER BY date DESC, created_at DESC`),
      // The latest 400 events, plus each item's latest check however old (a card shows it; src/shared/checks.ts).
      q<EventRow>(`SELECT id, item_id, at, actor, kind, detail, member_id FROM (SELECT id, item_id, at, actor, kind, detail, member_id FROM events ORDER BY at DESC LIMIT 400) recent
        UNION SELECT id, item_id, at, actor, kind, detail, member_id FROM (SELECT DISTINCT ON (item_id) id, item_id, at, actor, kind, detail, member_id FROM events
          WHERE kind = 'logged' AND item_id IS NOT NULL AND detail ~* $1 ORDER BY item_id, at DESC) checks
        ORDER BY at DESC`, [CHECK_SQL]),
      q<WorkLink>(`SELECT ${WORK_COLS} FROM work_links ORDER BY created_at DESC`),
      readSettings(db, rows),
      readPhotos(db, rows),
      // The demo stores no files, so it is never asked (and its payload stays as it was).
      // Not asked while files are off, and a database that has not run migration 0006 yet answers with none instead of failing the load.
      demo || !cfg.files ? Promise.resolve(undefined) : q<Attachment>(`SELECT ${ATT_COLS} FROM attachments ORDER BY created_at`).catch((e) => { if (/attachments/.test(String((e as Error).message)) && /does not exist/.test(String((e as Error).message))) return []; throw e; }),
    ]);
    if (!demo) {
      const avatars = await q<{ name: string; avatar: string }>("SELECT name, avatar FROM members WHERE active AND avatar IS NOT NULL").catch(() => []);
      for (const a of avatars) if (!photos[a.name]) photos[a.name] = a.avatar;
    }
    const total = performance.now() - t0;
    c.header("Server-Timing", [`total;dur=${total.toFixed(1)}`, `queries;desc="${spans.length}"`, ...spans.map((s, i) => `q${i + 1}-${s.name};dur=${s.ms.toFixed(1)}`)].join(", "));
    if (total > SLOW_STATE_MS) console.warn(`Slow /api/state: ${Math.round(total)} ms, ${spans.length} queries (${spans.map((s) => `${s.name} ${Math.round(s.ms)} ms`).join(", ")}).`);
    return c.json({ items, shipLog, events, workLinks, ...(attachments ? { attachments } : {}), meta: { demo, ...(demo ? {} : { attachmentsOn: Boolean(cfg.files) }), writeKey: !cfg.resolve && Boolean(cfg.writeKey), now: new Date().toISOString(), settings, photos, ...c.get("space").meta } });
  });

  app.get("/api/health", async (c) => {
    const db = dbOf(c);
    const [r] = await db.query<{ v: string }>("SELECT current_setting('server_version') AS v");
    return c.json({ ok: true, postgres: r?.v });
  });

  /* ----------------------------------------------------- create request */

  app.post("/api/items", async (c) => {
    const denied = refuseAct(c, "create");
    if (denied) return denied;
    const b = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
    const title = text(b.title), problem = text(b.problem), requester = text(b.requester), team = text(b.team);
    if (!title) return bad("Give the request a title.");
    if (!problem) return bad("Describe the problem in a sentence or two.");
    if (!requester) return bad("Say who is asking.");
    const demo = c.get("space").demo, db = dbOf(c);
    const words = vocabFor(demo, demo ? null : (await readSettings(db)).domains);
    if (!words.list.includes(team)) return bad(words.one === "team" ? "Pick the team that is asking." : "Pick the domain this belongs to.");
    const allowed = await touchList(db, demo);
    const touches = Array.isArray(b.touches) ? b.touches.filter((t) => allowed.includes(t as string)) : [];
    const link = text(b.link) || null;
    if (link && !isUrl(link)) return bad("The link must start with http:// or https://.");
    const id = newId("bl"), actor = c.get("actor");
    const item = await db.tx(async (q) => {
      await q("INSERT INTO items (id, title, problem, team, requester, touches, link) VALUES ($1, $2, $3, $4, $5, $6, $7)",
        [id, title, problem, team, requester, touches, link]);
      await event(q, id, actor, "created", requester === actor ? "Submitted the request" : `Submitted the request for ${requester}`, memberOf(c));
      return one(q, id);
    });
    // A new request gets its proposal now, so it is ready when it is opened. Never holds up the answer, never fails the request.
    if (item && !c.get("space").demo && scoringClient) void ensureProposal(db, item, false).catch(() => {});
    return c.json({ item }, 201);
  });

  app.get("/api/proposals", async (c) => {
    const db = dbOf(c);
    const proposals = await db.query<Proposal>(`SELECT ${PROPOSAL_COLS} FROM score_proposals WHERE resolved_at IS NULL OR resolved_at > now() - interval '400 days' ORDER BY created_at DESC LIMIT 600`);
    return c.json({ proposals, model: c.get("space").demo ? "stand-in" : scoringClient ? scoringModel : null, version: PROMPT_VERSION });
  });

  /* A GET on purpose: opening a request must not ask the viewer for a name. It only fills in what is missing, once, and is the same call as the one made on arrival. */
  app.get("/api/items/:id/proposal", async (c) => {
    const db = dbOf(c);
    const item = await one(db.query.bind(db), c.req.param("id"));
    if (!item) return bad("That item no longer exists.", 404);
    if (item.stage !== "triage") return bad("Only a request in triage gets proposed scores.", 409);
    return c.json(await ensureProposal(db, item, c.get("space").demo));
  });

  /* ---------------------------------------------------------------- edit */

  const EDITABLE = ["title", "problem", "team", "requester", "touches", "link", "owner", "impact", "reach", "confidence", "effort_days", "system_url", "target_date", "decision_note"] as const;
  const SCORE = new Set(["impact", "reach", "confidence", "effort_days"]);
  const NAME: Record<string, string> = { effort_days: "effort", system_url: "system link", target_date: "target date", decision_note: "what was done" };

  app.patch("/api/items/:id", async (c) => {
    const b = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
    const patch: Record<string, unknown> = {};
    for (const k of EDITABLE) if (k in b) patch[k] = b[k] === "" ? null : b[k];
    if (!Object.keys(patch).length) return bad("Nothing to change.");
    for (const k of ["impact", "reach", "confidence", "effort_days"] as const) if (patch[k] != null) patch[k] = Number(patch[k]);
    const invalid = validateInputs(patch);
    if (invalid) return bad(invalid);
    for (const k of ["title", "problem", "requester"] as const) if (k in patch && !text(patch[k])) return bad(`The ${k} cannot be empty.`);
    if ("team" in patch) {
      const demo = c.get("space").demo;
      const words = vocabFor(demo, demo ? null : (await readSettings(dbOf(c))).domains);
      if (!words.list.includes(String(patch.team))) return bad(`Pick one of the listed ${words.many}.`);
    }
    if ("touches" in patch) {
      if (!Array.isArray(patch.touches)) return bad("Touches is a list.");
      const allowed = await touchList(dbOf(c), c.get("space").demo);
      patch.touches = patch.touches.filter((t) => allowed.includes(t as string));
    }
    for (const k of ["link", "system_url"] as const) if (patch[k] != null && !isUrl(patch[k])) return bad("Links must start with http:// or https://.");
    if (patch.target_date != null && !/^\d{4}-\d{2}-\d{2}$/.test(String(patch.target_date))) return bad("Use a date like 2026-12-01.");

    const actor = c.get("actor");
    const db = dbOf(c);
    const result = await db.tx(async (q) => {
      const item = await one(q, c.req.param("id"));
      if (!item) return { error: bad("That item no longer exists.", 404) };
      const denied = refuseAct(c, "edit", item);
      if (denied) return { error: denied };
      const access = c.get("space").access;
      const fields = access && triageFieldError(access, item, Object.keys(patch));
      if (fields) return { error: bad(fields, 403) };
      if ("system_url" in patch && patch.system_url == null && item.stage === "live") return { error: bad("A live item keeps its system link. Move it out of Live first.", 409) };
      const cur = item as unknown as Record<string, unknown>;
      const changed = Object.keys(patch).filter((k) => JSON.stringify(cur[k] ?? null) !== JSON.stringify(patch[k] ?? null));
      const confirm = b.confirm_score === true && Object.keys(patch).some((k) => SCORE.has(k));
      if (!changed.length && !confirm) return { item };
      const sets: Record<string, unknown> = Object.fromEntries(changed.map((k) => [k, patch[k]]));
      const extra: string[] = ["updated_at = now()"];
      if (confirm || changed.some((k) => SCORE.has(k))) { extra.push("scored_at = now()"); sets.scored_by = actor; }
      const keys = Object.keys(sets);
      await q(`UPDATE items SET ${[...keys.map((k, i) => `${k} = $${i + 2}`), ...extra].join(", ")} WHERE id = $1`, [item.id, ...keys.map((k) => sets[k])]);
      await event(q, item.id, actor, "edited", changed.length ? `Changed ${changed.map((k) => (k === "team" && !c.get("space").demo ? "domain" : NAME[k] ?? k)).join(", ")}` : "Confirmed the score", memberOf(c));
      return { item: await one(q, item.id) };
    });
    return "error" in result ? result.error! : c.json({ item: result.item });
  });

  /* ---------------------------------------------------------------- move */

  app.post("/api/items/:id/move", async (c) => {
    type Body = { to?: Stage; system_url?: string; note?: string; merged_into?: string; expect?: Stage };
    const b: Body = await c.req.json<Body>().catch(() => ({}));
    const to = b.to as Stage;
    if (b.system_url && !isUrl(b.system_url)) return bad("The system link must start with http:// or https://.");
    const actor = c.get("actor");
    const db = dbOf(c);
    const result = await db.tx(async (q) => {
      // Lock the row so two people moving the same card cannot both win.
      const [locked] = await q<{ id: string }>("SELECT id FROM items WHERE id = $1 FOR UPDATE", [c.req.param("id")]);
      const item = locked ? await one(q, locked.id) : null;
      if (!item) return { error: bad("That item no longer exists.", 404) };
      const denied = refuseAct(c, "move", item);
      if (denied) return { error: denied };
      if (b.expect && b.expect !== item.stage) return { error: bad(`Someone moved this to ${label(item.stage)} a moment ago. Refresh to see the latest.`, 409) };
      let note = text(b.note) || null;
      let merged: Item | null = null;
      if (b.merged_into) {
        merged = await one(q, b.merged_into);
        if (!merged || merged.id === item.id) return { error: bad("Pick another item to merge into.") };
        if (to !== "declined") return { error: bad("Merging declines this request in favor of the other item.") };
        note = `Merged into “${merged.title}”.` + (note ? ` ${note}` : "");
      }
      const err = moveError(item, to, { system_url: b.system_url, note });
      if (err) return { error: bad(err, 409) };
      if (item.stage === to) return { item };

      const sets: Record<string, unknown> = { stage: to };
      if (b.system_url) sets.system_url = b.system_url;
      if (to === "declined" || to === "retired") sets.decision_note = note;
      // Parking keeps what was done so far and adds the reason with the date, so the card still says why it exists and why it waits.
      if (to === "parked") sets.decision_note = `${item.decision_note?.trim() ? `${item.decision_note.trim()}\n\n` : ""}Parked ${new Date().toISOString().slice(0, 10)}: ${note}`;
      if (merged) sets.merged_into = merged.id;
      if (to === "triage") { sets.decision_note = null; sets.merged_into = null; }
      const keys = Object.keys(sets);
      const extra = ["stage_changed_at = now()", "updated_at = now()"];
      if (to === "live" && !item.live_at) extra.push("live_at = now()");
      await q(`UPDATE items SET ${[...keys.map((k, i) => `${k} = $${i + 2}${k === "stage" ? "::stage" : ""}`), ...extra].join(", ")} WHERE id = $1`, [item.id, ...keys.map((k) => sets[k])]);
      const detail = merged ? `Merged into “${merged.title}”` : item.stage === "triage" && to === "idea" ? "Accepted into Idea" : `${label(item.stage)} → ${label(to)}${to === "parked" ? `: ${note}` : ""}`;
      await event(q, item.id, actor, item.stage === "triage" ? "triaged" : "moved", detail, memberOf(c));
      const after = await one(q, item.id);
      // Leaving triage settles the proposal: what the request was given is kept next to what was proposed.
      if (item.stage === "triage" && (to === "idea" || to === "declined") && after) {
        const open = await latestOpen(q, item.id);
        if (open) {
          const same = to === "idea" && after.impact === open.impact && after.reach === open.reach && after.confidence === open.confidence && after.effort_days === open.effort_days;
          await q(`UPDATE score_proposals SET resolved_at = now(), outcome = $2, accepted_impact = $3, accepted_reach = $4, accepted_confidence = $5, accepted_effort_days = $6 WHERE id = $1`,
            [open.id, to === "declined" ? "declined" : same ? "accepted" : "adjusted", to === "idea" ? after.impact : null, to === "idea" ? after.reach : null, to === "idea" ? after.confidence : null, to === "idea" ? after.effort_days : null]);
        }
      }
      // Back into triage (including a reopened one): the next proposal is made when it is opened.
      return { item: after };
    });
    return "error" in result ? result.error! : c.json({ item: result.item });
  });

  /* ------------------------------------------------------------ ship log */

  app.post("/api/items/:id/log", async (c) => {
    const b = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
    const metric = text(b.metric), unit = text(b.unit), date = text(b.date), value = Number(b.value);
    if (!metric) return bad("Name what was measured.");
    if (b.value === "" || b.value == null || !Number.isFinite(value)) return bad("The value must be a number.");
    if (!unit) return bad("Give the unit, for example meetings, % or hours.");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return bad("Use the date it was measured, like 2026-11-05.");
    if (date > new Date().toISOString().slice(0, 10)) return bad("A result cannot be measured in the future.");
    const source = text(b.source_url) || null;
    if (source && !isUrl(source)) return bad("The source must start with http:// or https://.");
    const actor = c.get("actor");
    const db = dbOf(c);
    const result = await db.tx(async (q) => {
      const item = await one(q, c.req.param("id"));
      if (!item) return { error: bad("That item no longer exists.", 404) };
      const denied = refuseAct(c, "log", item);
      if (denied) return { error: denied };
      if (!canLogResults(item.stage)) return { error: bad("Results are logged against items that are building or live.", 409) };
      const id = newId("sl");
      await q("INSERT INTO ship_log (id, item_id, date, metric, value, unit, note, source_url) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
        [id, item.id, date, metric, value, unit, text(b.note) || null, source]);
      await q("UPDATE items SET updated_at = now() WHERE id = $1", [item.id]);
      await event(q, item.id, actor, "logged", `Logged ${metric}: ${value}${unit === "%" ? "%" : ` ${unit}`}`, memberOf(c));
      const [entry] = await q<ShipLogEntry>(`SELECT ${LOG_COLS} FROM ship_log WHERE id = $1`, [id]);
      return { entry };
    });
    return "error" in result ? result.error! : c.json({ entry: result.entry }, 201);
  });

  /* ----------------------------------------------------------- work links */

  /** Asks GitHub once, briefly, what a pasted pull request is called and how it stands. Any failure leaves the pasted address as it is. */
  const lookUpPullRequest = async (repo: string, number: number, token: string | undefined) => {
    try {
      const headers: Record<string, string> = { accept: "application/vnd.github+json", "user-agent": "gtm-backlog" };
      if (token) headers.authorization = `Bearer ${token}`;
      const res = await (cfg.fetch ?? fetch)(`https://api.github.com/repos/${repo}/pulls/${number}`, { headers, signal: AbortSignal.timeout(2500) });
      return res.ok ? readPullRequest(await res.json()) : null;
    } catch { return null; }
  };

  app.post("/api/items/:id/links", async (c) => {
    const b = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
    const parsed = parseWorkLink(b.url);
    if ("error" in parsed) return bad(parsed.error);
    const given = text(b.title).slice(0, 200);
    let { title, meta } = parsed, state: WorkLink["state"] = null;
    if (parsed.kind === "pr") {
      // The demo is open to everyone, so it never spends the real space's GitHub allowance.
      const hit = c.get("space").demo ? null : await lookUpPullRequest(String(parsed.meta.repo), Number(parsed.meta.number), cfg.githubToken);
      if (hit) { title = hit.title; state = hit.state; meta = { ...meta, ...hit.meta }; } // else: the address as pasted, state unknown
    }
    if (given && (parsed.kind === "session" || parsed.kind === "doc")) title = given;
    const actor = c.get("actor");
    const db = dbOf(c);
    const result = await db.tx(async (q) => {
      const item = await one(q, c.req.param("id"));
      if (!item) return { error: bad("That item no longer exists.", 404) };
      const denied = refuseAct(c, "link", item);
      if (denied) return { error: denied };
      const [dup] = await q<{ id: string }>("SELECT id FROM work_links WHERE item_id = $1 AND url = $2", [item.id, parsed.url]);
      if (dup) return { error: bad("That link is already on this item.", 409) };
      const id = newId("wl");
      await q("INSERT INTO work_links (id, item_id, kind, url, title, state, meta, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7::text::jsonb, $8)",
        [id, item.id, parsed.kind, parsed.url, title, state, JSON.stringify(meta), actor]);
      await q("UPDATE items SET updated_at = now() WHERE id = $1", [item.id]);
      await event(q, item.id, actor, "edited", `Linked ${kindWord(parsed.kind)}${parsed.kind === "pr" && meta.number ? ` #${meta.number}` : parsed.kind === "repo" || parsed.kind === "commit" ? ` ${title}` : ""}`, memberOf(c));
      const [link] = await q<WorkLink>(`SELECT ${WORK_COLS} FROM work_links WHERE id = $1`, [id]);
      return { link };
    });
    return "error" in result ? result.error! : c.json({ link: result.link }, 201);
  });

  app.delete("/api/items/:id/links/:linkId", async (c) => {
    const actor = c.get("actor");
    const db = dbOf(c);
    const result = await db.tx(async (q) => {
      const [link] = await q<WorkLink>(`SELECT ${WORK_COLS} FROM work_links WHERE id = $1 AND item_id = $2`, [c.req.param("linkId"), c.req.param("id")]);
      if (!link) return { error: bad("That link is already gone.", 404) };
      const item = await one(q, link.item_id);
      const denied = item && refuseAct(c, "link", item);
      if (denied) return { error: denied };
      await q("DELETE FROM work_links WHERE id = $1", [link.id]);
      await q("UPDATE items SET updated_at = now() WHERE id = $1", [link.item_id]);
      await event(q, link.item_id, actor, "edited", `Removed the ${kindWord(link.kind)} ${link.title}`, memberOf(c));
      return { ok: true };
    });
    return "error" in result ? result.error! : c.json({ ok: true });
  });

  /* --------------------------------------------------------- attachments
     Bytes live in the file store under a key the server makes (att_ and random hex) and keeps in the database row of the space
     that asked. A file is never read by a key from the URL or from its name: GET looks the id up in the caller's own space first
     (an anonymous visitor is in the demo, which has none), so the demo cannot reach a real file. No public address exists. */

  const noFiles = (c: Context<Ctx>) =>
    c.get("space").demo ? bad("The demo does not store files.", 403) : !cfg.files ? bad("Attachments are not set up on this server.", 503) : null;

  app.put("/api/items/:id/attachments", async (c) => {
    const off = noFiles(c);
    if (off) return off;
    const given = cleanName(c.req.query("name") ?? "");
    if (!given) return bad("The file has no name.");
    const declared = Number(c.req.header("content-length") ?? NaN);
    if (!Number.isFinite(declared)) return bad("Send the file with its size.", 411);
    if (declared > MAX_FILE_BYTES) return bad(`That file is over ${MAX_FILE_BYTES / 1024 / 1024} MB.`, 413);
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    if (bytes.byteLength > MAX_FILE_BYTES) return bad(`That file is over ${MAX_FILE_BYTES / 1024 / 1024} MB.`, 413);
    const kind = sniff(bytes, given);
    if ("error" in kind) return bad(kind.error, 415);
    const name = nameFor(given, kind.type);
    const actor = c.get("actor"), db = dbOf(c), id = newId("att"), key = `att_${crypto.randomUUID().replace(/-/g, "")}`;
    const files = cfg.files!;
    await files.put(key, bytes);
    try {
      const result = await db.tx(async (q) => {
        const [locked] = await q<{ id: string }>("SELECT id FROM items WHERE id = $1 FOR UPDATE", [c.req.param("id")]); // one upload at a time per card, so the limits hold
        const item = locked && (await one(q, locked.id));
        if (!item) return { error: bad("That item no longer exists.", 404) };
        const denied = refuseAct(c, "attach", item);
        if (denied) return { error: denied };
        const [t] = await q<{ n: number; total: number }>("SELECT count(*)::int AS n, coalesce(sum(size), 0)::bigint AS total FROM attachments");
        const [mine] = await q<{ n: number }>("SELECT count(*)::int AS n FROM attachments WHERE item_id = $1", [item.id]);
        if (mine.n >= MAX_FILES_PER_CARD) return { error: bad(`A card holds at most ${MAX_FILES_PER_CARD} files. Remove one first.`, 409) };
        if (Number(t.total) + bytes.byteLength > MAX_TOTAL_BYTES) return { error: bad("The backlog's file space is full. Remove a file first.", 409) };
        await q("INSERT INTO attachments (id, item_id, name, content_type, size, storage_key, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7)", [id, item.id, name, kind.type, bytes.byteLength, key, actor]);
        await q("UPDATE items SET updated_at = now() WHERE id = $1", [item.id]);
        await event(q, item.id, actor, "edited", `Added the file ${name}`, memberOf(c));
        return { attachment: (await q<Attachment>(`SELECT ${ATT_COLS} FROM attachments WHERE id = $1`, [id]))[0] };
      });
      if ("error" in result) { await files.delete(key).catch(() => {}); return result.error!; }
      return c.json({ attachment: result.attachment }, 201);
    } catch (e) {
      await files.delete(key).catch(() => {});
      throw e;
    }
  });

  app.get("/api/attachments/:id", async (c) => {
    if (c.get("space").demo) return bad("That file is not here.", 404);
    const files = cfg.files;
    if (!files) return bad("Attachments are not set up on this server.", 503);
    const [row] = await dbOf(c).query<{ name: string; content_type: string; size: number; storage_key: string }>("SELECT name, content_type, size, storage_key FROM attachments WHERE id = $1", [c.req.param("id")]);
    if (!row) return bad("That file is not here.", 404);
    const body = await files.get(row.storage_key);
    if (!body) return bad("That file is not here.", 404);
    const ascii = row.name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
    const inline = isInline(row.content_type);
    return new Response(body as BodyInit, { headers: {
      "content-type": row.content_type, "content-length": String(row.size),
      "content-disposition": `${inline ? "inline" : "attachment"}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(row.name).replace(/['()*]/g, (ch) => "%" + ch.charCodeAt(0).toString(16).toUpperCase())}`,
      "x-content-type-options": "nosniff", "content-security-policy": "sandbox", "cache-control": "private, no-store",
    } });
  });

  app.delete("/api/attachments/:id", async (c) => {
    const off = noFiles(c);
    if (off) return off;
    const actor = c.get("actor");
    const db = dbOf(c);
    const result = await db.tx(async (q) => {
      const [row] = await q<{ id: string; item_id: string; name: string; storage_key: string }>("SELECT id, item_id, name, storage_key FROM attachments WHERE id = $1", [c.req.param("id")]);
      if (!row) return { error: bad("That file is already gone.", 404) };
      const item = await one(q, row.item_id);
      const denied = item && refuseAct(c, "attach", item);
      if (denied) return { error: denied };
      await q("DELETE FROM attachments WHERE id = $1", [row.id]);
      await q("UPDATE items SET updated_at = now() WHERE id = $1", [row.item_id]);
      await event(q, row.item_id, actor, "edited", `Removed the file ${row.name}`, memberOf(c));
      return { key: row.storage_key };
    });
    if ("error" in result) return result.error!;
    await cfg.files!.delete(result.key).catch((e) => console.error("Could not delete a stored file:", e)); // the row is gone, so nothing points at it
    return c.json({ ok: true });
  });

  /* ------------------------------------------------------------ settings */

  app.put("/api/settings/:key", async (c) => {
    const key = c.req.param("key");
    const b = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
    const denied = refuseAct(c, "settings");
    if (denied) return denied;
    const isList = (LIST_KEYS as readonly string[]).includes(key);
    if (isList && c.get("space").demo) return bad("The demo's lists are fixed.", 403);
    const checked = checkSetting(key, b.value);
    if ("error" in checked) return bad(checked.error, SETTING_KEYS.includes(key as SettingKey) ? 400 : 404);
    const actor = c.get("actor");
    const db = dbOf(c);
    if (isList) {
      // A value that cards still use stays in the list: rename it (which moves the cards) or move them first.
      const was = ((await readSettings(db))[key as ListKey] ?? (key === "domains" ? [...vocabFor(false).list] : [...REAL_TOUCHES])).map((w) => w.toLowerCase());
      const keptExact = new Set(checked.value as string[]);
      const used = key === "domains"
        ? await db.query<{ w: string; n: number }>("SELECT team AS w, count(*)::int AS n FROM items GROUP BY team")
        : await db.query<{ w: string; n: number }>("SELECT t AS w, count(*)::int AS n FROM items, unnest(touches) t GROUP BY t");
      // Only a value that was in the list can be taken out of it; one a card carries that never was stays offered anyway.
      const stuck = used.find((u) => was.includes(u.w.toLowerCase()) && !keptExact.has(u.w));
      if (stuck) return bad(`${stuck.w} is used by ${stuck.n} card${stuck.n === 1 ? "" : "s"}. Rename it to move them, or move them first.`, 409);
    }
    await db.tx(async (q) => {
      await q("INSERT INTO settings (key, value, updated_at) VALUES ($1, $2::text::jsonb, now()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()", [key, JSON.stringify(checked.value)]);
      await event(q, null, actor, "settings", key === "accent" ? `Set the accent colour to ${checked.value}` : key === "team_glyphs" ? "Changed the team glyphs" : key === "domains" ? "Changed the list of domains" : key === "touches" ? "Changed the list of touches" : "Changed the team colours", memberOf(c));
    });
    dropSettings(db);
    return c.json({ key, value: checked.value, settings: await readSettings(db) });
  });

  /* Rename a domain or a touch: every card that carries it moves with it, and renaming onto a word already in the list merges the two.
     Real space only. One transaction, one activity event per card. */
  app.post("/api/lists/:kind/rename", async (c) => {
    const kind = c.req.param("kind") as ListKey;
    if (!(LIST_KEYS as readonly string[]).includes(kind)) return bad("No such list.", 404);
    if (c.get("space").demo) return bad("The demo's lists are fixed.", 403);
    const denied = refuseAct(c, "settings");
    if (denied) return denied;
    const b = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
    const from = text(b.from), checked = checkList(kind, [text(b.to)]);
    if (!from) return bad("Say which one to rename.");
    if ("error" in checked) return bad(checked.error);
    const asked = checked.value[0];
    const actor = c.get("actor"), db = dbOf(c);
    const result = await db.tx(async (q) => {
      const rows = await q<{ key: string; val: unknown }>("SELECT key, value AS val FROM settings WHERE key = $1", [kind]);
      const stored = Array.isArray(rows[0]?.val) ? (rows[0].val as string[]) : kind === "domains" ? [...vocabFor(false).list] : [...REAL_TOUCHES];
      const used = kind === "domains" ? await q<{ w: string }>("SELECT DISTINCT team AS w FROM items") : await q<{ w: string }>("SELECT DISTINCT unnest(touches) AS w FROM items");
      const have = [...new Set([...stored, ...used.map((u) => u.w)])];
      if (!have.includes(from)) return { error: bad("That one is not in the list any more.", 404) };
      // Renaming onto a word already there (in any case) merges onto that word's own spelling; a case-only change of the same word is a plain rename.
      const twin = have.find((w) => w !== from && w.toLowerCase() === asked.toLowerCase());
      const to = twin ?? asked;
      if (to === from) return { moved: 0 };
      const moved = kind === "domains"
        ? await q<{ id: string }>("UPDATE items SET team = $2 WHERE team = $1 RETURNING id", [from, to])
        : await q<{ id: string }>("UPDATE items SET touches = ARRAY(SELECT x FROM (SELECT x, min(o) AS o FROM unnest(array_replace(touches, $1::text, $2::text)) WITH ORDINALITY AS u(x, o) GROUP BY x) s ORDER BY o) WHERE $1::text = ANY(touches) RETURNING id", [from, to]);
      // Only the listed words are saved; a word a card carries that was never listed stays unlisted (a renamed one becomes listed).
      const next: string[] = [];
      for (const w of stored.includes(from) ? stored : [...stored, to]) { const m = w === from ? to : w; if (!next.some((x) => x.toLowerCase() === m.toLowerCase())) next.push(m); }
      await q("INSERT INTO settings (key, value, updated_at) VALUES ($1, $2::text::jsonb, now()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()", [kind, JSON.stringify(next)]);
      if (kind === "domains") {
        // A domain's glyph and colour follow its new name (unless the target already has its own).
        for (const k of ["team_glyphs", "team_colors"]) {
          const r = await q<{ val: Record<string, unknown> }>("SELECT value AS val FROM settings WHERE key = $1", [k]);
          const m = r[0]?.val;
          if (m && typeof m === "object" && from in m) {
            const { [from]: v, ...rest } = m as Record<string, unknown>;
            await q("UPDATE settings SET value = $2::text::jsonb, updated_at = now() WHERE key = $1", [k, JSON.stringify(to in rest ? rest : { ...rest, [to]: v })]);
          }
        }
      }
      for (const m of moved) await event(q, m.id, actor, "edited", `Changed ${kind === "domains" ? "domain" : "touches"}: ${from} to ${to}`, memberOf(c));
      if (kind === "domains") {
        const holders = await q<{ id: string; domains: string[] }>("SELECT id, domains FROM members WHERE $1 = ANY(domains)", [from]);
        for (const h of holders) {
          const nextDomains = [...new Set((Array.isArray(h.domains) ? h.domains : []).map((d) => (d === from ? to : d)))];
          await q("UPDATE members SET domains = $2, updated_at = now() WHERE id = $1", [h.id, nextDomains]);
        }
      }
      await event(q, null, actor, "settings", `Renamed the ${kind === "domains" ? "domain" : "touch"} ${from} to ${to} (${moved.length} card${moved.length === 1 ? "" : "s"})`, memberOf(c));
      return { moved: moved.length };
    });
    if ("error" in result) return result.error!;
    dropSettings(db);
    return c.json({ ...result, settings: await readSettings(db) });
  });

  /* A person's own photo. Only the signed-in person's own address can be written, and only in the real space:
     the demo has no addresses and a script with the write key is nobody. */
  const photoOwner = (c: Context<Ctx>) => {
    const space = c.get("space");
    if (space.demo || space.access === null) return null;
    return space.email ? space.email.trim().toLowerCase() : null;
  };
  app.put("/api/me/photo", async (c) => {
    const email = photoOwner(c);
    if (!email) return bad("A photo belongs to a signed-in person in the real backlog.", 403);
    const b = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
    const checked = checkPhoto(b.photo);
    if ("error" in checked) return bad(checked.error);
    const actor = c.get("actor"), db = dbOf(c);
    await db.tx(async (q) => {
      await q("INSERT INTO settings (key, value, updated_at) VALUES ('user_photos', $1::text::jsonb, now()) ON CONFLICT (key) DO UPDATE SET value = CASE WHEN jsonb_typeof(settings.value) = 'object' THEN settings.value || EXCLUDED.value ELSE EXCLUDED.value END, updated_at = now()",
        [JSON.stringify({ [email]: { name: actor, photo: checked.value } })]);
      await event(q, null, actor, "settings", "Changed their photo", memberOf(c));
    });
    dropSettings(db);
    return c.json({ photos: await readPhotos(db) });
  });
  app.delete("/api/me/photo", async (c) => {
    const email = photoOwner(c);
    if (!email) return bad("A photo belongs to a signed-in person in the real backlog.", 403);
    const actor = c.get("actor"), db = dbOf(c);
    await db.tx(async (q) => {
      await q("UPDATE settings SET value = value - $1::text, updated_at = now() WHERE key = 'user_photos' AND jsonb_typeof(value) = 'object'", [email]);
      await event(q, null, actor, "settings", "Removed their photo", memberOf(c));
    });
    dropSettings(db);
    return c.json({ photos: await readPhotos(db) });
  });

  /* -------------------------------------------------------------- members
     The demo has none. A member reads their own row; an owner reads and changes every row. Keys are for agents, and the secret leaves the server once. */

  const ownerOnly = (c: Context<Ctx>) => (c.get("space").demo ? bad("The demo has no members.", 403) : refuseAct(c, "members"));
  interface MemberOut {
    id: string; name: string; email: string | null; kind: string; role: string; domains: string[] | null; avatar: string | null; active: boolean;
    key_prefix: string | null; key_created: string | null;
  }
  const domainsOf = (v: unknown): string[] => (Array.isArray(v) ? v.filter((d): d is string => typeof d === "string") : []);
  const memberList = (db: Db) => db.query<MemberOut>(
    `SELECT m.id, m.name, m.email, m.kind, m.role, m.domains, m.avatar, m.active, k.prefix AS key_prefix, k.created_at AS key_created
       FROM members m LEFT JOIN member_keys k ON k.member_id = m.id AND k.revoked_at IS NULL ORDER BY m.created_at, m.name`);
  const present = (r: MemberOut) => ({
    id: r.id, name: r.name, email: r.email, kind: r.kind, role: r.role, domains: domainsOf(r.domains), avatar: r.avatar, active: r.active,
    key: r.key_prefix ? { prefix: r.key_prefix, created_at: r.key_created } : null,
  });
  const domainChoices = async (db: Db) => {
    const base = vocabFor(false, (await readSettings(db)).domains).list;
    const used = await db.query<{ team: string }>("SELECT DISTINCT team FROM items");
    return [...new Set([...base, ...used.map((u) => u.team)])];
  };
  const checkAvatar = (v: unknown): { value: string | null } | { error: string } => {
    if (v == null || v === "") return { value: null };
    if (typeof v !== "string") return { error: "The avatar must be an image." };
    if (v.startsWith("data:")) { const checked = checkPhoto(v); return "error" in checked ? checked : { value: checked.value }; }
    const url = cleanPicture(v);
    return url ? { value: url } : { error: "Use a photo or an https address." };
  };

  app.get("/api/members", async (c) => {
    if (c.get("space").demo) return bad("The demo has no members.", 403);
    const access = c.get("space").access;
    if (access === null) return bad("You are not a member of this backlog.", 403);
    let rows = await memberList(dbOf(c));
    if (access && access.enforce && access.role === "member" && access.id) rows = rows.filter((r) => r.id === access.id);
    return c.json({ members: rows.map(present) });
  });

  app.post("/api/members", async (c) => {
    const denied = ownerOnly(c);
    if (denied) return denied;
    const b = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
    const name = text(b.name).replace(/\s+/g, " ").slice(0, 60);
    if (!name) return bad("Give the member a name.");
    const kind = b.kind === "agent" || b.kind === "person" ? b.kind : "";
    if (!kind) return bad("Kind is person or agent.");
    const role = b.role === "owner" || b.role === "member" ? b.role : "";
    if (!role) return bad("Role is owner or member.");
    const emailRaw = text(b.email).toLowerCase();
    if (kind === "agent" && emailRaw) return bad("An agent has no Google address.");
    if (kind === "agent" && role === "owner") return bad("An agent cannot be an owner.");
    if (kind === "person" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailRaw)) return bad("A person needs the Google address they sign in with.");
    const avatar = checkAvatar(b.avatar);
    if ("error" in avatar) return bad(avatar.error);
    const db = dbOf(c);
    const allowed = await domainChoices(db);
    const domains = Array.isArray(b.domains) ? b.domains.filter((d): d is string => typeof d === "string") : [];
    if (domains.some((d) => !allowed.includes(d))) return bad("Pick domains from the list.");
    const id = newId("mb"), actor = c.get("actor");
    const result = await db.tx(async (q) => {
      const [owners] = await q<{ n: number }>("SELECT count(*)::int AS n FROM members WHERE role = 'owner' AND active");
      if ((owners?.n ?? 0) === 0 && role !== "owner") return { error: bad("The first member has to be an owner.") };
      const [nameClash] = await q<{ id: string }>("SELECT id FROM members WHERE lower(name) = lower($1)", [name]);
      if (nameClash) return { error: bad("That name is already a member.", 409) };
      if (emailRaw) {
        const [mailClash] = await q<{ id: string }>("SELECT id FROM members WHERE email = $1", [emailRaw]);
        if (mailClash) return { error: bad("That address is already a member.", 409) };
      }
      await q("INSERT INTO members (id, name, email, kind, role, domains, avatar) VALUES ($1, $2, $3, $4, $5, $6, $7)", [id, name, emailRaw || null, kind, role, domains, avatar.value]);
      await event(q, null, actor, "settings", `Added ${name} as ${role === "owner" ? "an owner" : "a member"}`, memberOf(c));
      return { ok: true };
    });
    if ("error" in result) return result.error!;
    const row = (await memberList(db)).find((r) => r.id === id);
    return c.json({ member: row ? present(row) : { id, name } }, 201);
  });

  app.patch("/api/members/:id", async (c) => {
    const denied = ownerOnly(c);
    if (denied) return denied;
    const b = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
    const db = dbOf(c), actor = c.get("actor");
    const result = await db.tx(async (q) => {
      const [cur] = await q<{ id: string; name: string; kind: string; role: string; domains: unknown; active: boolean }>("SELECT id, name, kind, role, domains, active FROM members WHERE id = $1", [c.req.param("id")]);
      if (!cur) return { error: bad("That member is not here.", 404) };
      const name = "name" in b ? text(b.name).replace(/\s+/g, " ").slice(0, 60) : cur.name;
      if (!name) return { error: bad("Give the member a name.") };
      const role = "role" in b ? b.role : cur.role;
      if (role !== "owner" && role !== "member") return { error: bad("Role is owner or member.") };
      if (cur.kind === "agent" && role === "owner") return { error: bad("An agent cannot be an owner.") };
      const active = "active" in b ? b.active === true : cur.active;
      if (cur.role === "owner" && cur.active && (role !== "owner" || !active)) {
        // Lock every active owner, in id order, so two demotions cannot both pass the count.
        const owners = await q<{ id: string }>("SELECT id FROM members WHERE role = 'owner' AND active ORDER BY id FOR UPDATE");
        if (!owners.some((o) => o.id !== cur.id)) return { error: bad("The backlog needs an owner.", 409) };
      }
      let domains = domainsOf(cur.domains);
      if ("domains" in b) {
        if (!Array.isArray(b.domains)) return { error: bad("Pick domains from the list.") };
        const wanted = b.domains.filter((d): d is string => typeof d === "string");
        const allowed = await domainChoices(db);
        if (wanted.some((d) => !allowed.includes(d)) || wanted.length !== b.domains.length) return { error: bad("Pick domains from the list.") };
        domains = wanted;
      }
      const avatar = "avatar" in b ? checkAvatar(b.avatar) : null;
      if (avatar && "error" in avatar) return { error: bad(avatar.error) };
      const [nameClash] = await q<{ id: string }>("SELECT id FROM members WHERE lower(name) = lower($1) AND id <> $2", [name, cur.id]);
      if (nameClash) return { error: bad("That name is already a member.", 409) };
      if (avatar) await q("UPDATE members SET name = $2, role = $3, domains = $4, avatar = $5, active = $6, updated_at = now() WHERE id = $1", [cur.id, name, role, domains, avatar.value, active]);
      else await q("UPDATE members SET name = $2, role = $3, domains = $4, active = $5, updated_at = now() WHERE id = $1", [cur.id, name, role, domains, active]);
      await event(q, null, actor, "settings", `Changed ${name}`, memberOf(c));
      return { ok: true };
    });
    if ("error" in result) return result.error!;
    const row = (await memberList(db)).find((r) => r.id === c.req.param("id"));
    return c.json({ member: row ? present(row) : null });
  });

  app.post("/api/members/:id/key", async (c) => {
    const denied = ownerOnly(c);
    if (denied) return denied;
    const made = newMemberKey(), db = dbOf(c), actor = c.get("actor");
    const result = await db.tx(async (q) => {
      const [m] = await q<{ id: string; name: string; kind: string }>("SELECT id, name, kind FROM members WHERE id = $1", [c.req.param("id")]);
      if (!m) return { error: bad("That member is not here.", 404) };
      if (m.kind !== "agent") return { error: bad("Only an agent has a key.") };
      await q("UPDATE member_keys SET revoked_at = now() WHERE member_id = $1 AND revoked_at IS NULL", [m.id]);
      await q("INSERT INTO member_keys (id, member_id, key_hash, prefix) VALUES ($1, $2, $3, $4)", [newId("mk"), m.id, made.hash, made.prefix]);
      await event(q, null, actor, "settings", `Created a key for ${m.name}`, memberOf(c));
      return { ok: true };
    });
    if ("error" in result) return result.error!;
    return c.json({ key: made.key, prefix: made.prefix }, 201);
  });

  app.delete("/api/members/:id/key", async (c) => {
    const denied = ownerOnly(c);
    if (denied) return denied;
    const db = dbOf(c), actor = c.get("actor");
    await db.tx(async (q) => {
      const [m] = await q<{ name: string }>("SELECT name FROM members WHERE id = $1", [c.req.param("id")]);
      await q("UPDATE member_keys SET revoked_at = now() WHERE member_id = $1 AND revoked_at IS NULL", [c.req.param("id")]);
      if (m) await event(q, null, actor, "settings", `Revoked ${m.name}'s key`, memberOf(c));
    });
    return c.json({ ok: true });
  });

  /* A comment is on any card. A check is a logged verdict on a card the caller owns, and it is what the card shows as its latest check. */

  app.post("/api/items/:id/comments", async (c) => {
    const b = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
    const note = text(b.text);
    if (!note) return bad("Write the comment.");
    if (note.length > 2000) return bad("That comment is too long.");
    const actor = c.get("actor"), db = dbOf(c);
    const result = await db.tx(async (q) => {
      const item = await one(q, c.req.param("id"));
      if (!item) return { error: bad("That item no longer exists.", 404) };
      const denied = refuseAct(c, "comment", item);
      if (denied) return { error: denied };
      await event(q, item.id, actor, "comment", note, memberOf(c));
      return { ok: true };
    });
    return "error" in result ? result.error! : c.json({ ok: true }, 201);
  });

  app.post("/api/items/:id/checks", async (c) => {
    const b = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
    const name = text(b.name), verdict = text(b.verdict).toLowerCase();
    if (!/^[A-Za-z][A-Za-z0-9 .\-]{0,30}$/.test(name)) return bad("Name the check in a few words.");
    if (verdict !== "pass" && verdict !== "fail") return bad("A check is pass or fail.");
    const extra = text(b.note).slice(0, 500);
    const detail = `${name}: ${verdict}` + (extra ? `. ${extra}` : "");
    const actor = c.get("actor"), db = dbOf(c);
    const result = await db.tx(async (q) => {
      const item = await one(q, c.req.param("id"));
      if (!item) return { error: bad("That item no longer exists.", 404) };
      const denied = refuseAct(c, "log", item);
      if (denied) return { error: denied };
      await event(q, item.id, actor, "logged", detail, memberOf(c));
      return { ok: true };
    });
    return "error" in result ? result.error! : c.json({ ok: true }, 201);
  });

  app.all("/api/*", () => bad("No such endpoint.", 404));
  return app;
}
