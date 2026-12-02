/* One-off: give every card in the REAL backlog its domain (items.team), from scripts/domain-mapping.json.
   Not a migration on purpose: migrations also run on the demo schema, and the demo keeps its teams.

   node scripts/relabel-domains.mjs                         dry run: reads only, prints the plan
   node scripts/relabel-domains.mjs --apply --backup f.json writes f.json (id, old team), then updates in one transaction
   node scripts/relabel-domains.mjs --restore f.json        puts every old value back from a backup
   The database is DATABASE_URL (run it with `infisical run --path /supabase`, then export DATABASE_URL from GTM_BACKLOG_DATABASE_URL).
   It never prints the URL. It refuses to apply while any card has no mapping, or a mapping names a domain outside DOMAINS. */

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import postgres from "postgres";

const args = process.argv.slice(2);
const flag = (n) => { const i = args.indexOf(n); return i < 0 ? null : (args[i + 1] ?? true); };
const url = process.env.DATABASE_URL || process.env.GTM_BACKLOG_DATABASE_URL;
if (!url) { console.error("Set DATABASE_URL."); process.exit(1); }
const DOMAINS = ["Desks", "GTM Backlog", "Job search", "Leandrive", "Portfolio and content", "Terms of the World", "Ways of working"];
const mapping = JSON.parse(readFileSync(new URL("./domain-mapping.json", import.meta.url), "utf8"));
const bad = Object.entries(mapping).filter(([, d]) => !DOMAINS.includes(d));
if (bad.length) { console.error("Mapping names unknown domains:", bad); process.exit(1); }

const sql = postgres(url, { prepare: false, max: 1, connect_timeout: 10 });
const ACTOR = "script: relabel-domains";
try {
  const restore = flag("--restore");
  if (restore) {
    if (restore === true || !existsSync(restore)) { console.error("--restore needs the path of a backup file."); process.exit(1); }
    const backup = JSON.parse(readFileSync(restore, "utf8"));
    // Only a card still on the domain this script gave it goes back; a card changed by hand since keeps his change.
    let n = 0; const kept = [];
    await sql.begin("read write", async (t) => {
      for (const [id, team] of Object.entries(backup)) {
        const [cur] = await t`SELECT team FROM items WHERE id = ${id}`;
        if (!cur || cur.team === team) continue;
        if (cur.team !== mapping[id]) { kept.push(`${id} (now ${cur.team})`); continue; }
        await t`UPDATE items SET team = ${team} WHERE id = ${id}`;
        await t`INSERT INTO events (id, item_id, actor, kind, detail) VALUES (${"ev_" + crypto.randomUUID().replace(/-/g, "").slice(0, 12)}, ${id}, ${ACTOR}, 'edited', 'Changed team (restored)')`;
        n++;
      }
    });
    if (kept.length) console.log("Left alone, changed by hand since:", kept.join(", "));
    console.log(`Restored ${n} cards.`);
  } else {
    const apply = args.includes("--apply");
    // Never a session-level SET: through a transaction pooler it can stay on a shared backend connection and block the app's own writes.
    await sql`RESET default_transaction_read_only`;
    const rows = await sql`SELECT id, team FROM items ORDER BY id`; // the write below re-checks each card, so a hand edit in between is never overwritten
    const unmapped = rows.filter((r) => !mapping[r.id]);
    const stale = Object.keys(mapping).filter((id) => !rows.some((r) => r.id === id));
    const changes = rows.filter((r) => mapping[r.id] && mapping[r.id] !== r.team);
    const per = {}; for (const r of rows) if (mapping[r.id]) per[mapping[r.id]] = (per[mapping[r.id]] ?? 0) + 1;
    console.log(`${rows.length} cards, ${changes.length} to change.`, per);
    if (unmapped.length) console.log("No mapping for:", unmapped.map((r) => `${r.id} (${r.team})`).join(", "));
    if (stale.length) console.log("Mapped but not in the database (ignored):", stale.join(", "));
    if (apply) {
      if (unmapped.length) { console.error("Refusing to apply: every card needs a mapping."); process.exit(1); }
      const file = flag("--backup");
      if (!file || file === true) { console.error("--apply needs --backup <file>."); process.exit(1); }
      if (existsSync(file)) { console.error(`${file} exists; pick a new name so a backup is never overwritten.`); process.exit(1); }
      writeFileSync(file, JSON.stringify(Object.fromEntries(rows.map((r) => [r.id, r.team])), null, 1), { flag: "wx" });
      const skipped = [];
      await sql.begin("read write", async (t) => {
        for (const r of changes) {
          const done = await t`UPDATE items SET team = ${mapping[r.id]} WHERE id = ${r.id} AND team = ${r.team} RETURNING id`;
          if (!done.length) { skipped.push(r.id); continue; }
          await t`INSERT INTO events (id, item_id, actor, kind, detail) VALUES (${"ev_" + crypto.randomUUID().replace(/-/g, "").slice(0, 12)}, ${r.id}, ${ACTOR}, 'edited', ${`Changed team: ${r.team} to ${mapping[r.id]}`})`;
        }
      });
      console.log(`Updated ${changes.length - skipped.length} cards. Backup: ${file}`);
      if (skipped.length) console.log("Changed by hand since the read, left alone (rerun to see them):", skipped.join(", "));
    } else {
      for (const r of changes) console.log(`${r.id}: ${r.team} -> ${mapping[r.id]}`);
    }
  }
} finally { await sql.end(); }
