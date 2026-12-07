/* Roles in the real space: who may accept, who may touch a card, and which key is whose.
   The demo is the same visitor it was. Google is not called; sessions are signed the way auth.test.ts signs them. */
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sign, SESSION_SECONDS, authConfigFromEnv, type AuthConfig } from "../src/server/auth";
import { migrate, pglite, type Db } from "../src/server/db";
import { createHosted } from "../src/server/hosted";
import { canAct, ownsCard, triageFieldError, type Access } from "../src/shared/roles";
import { allMigrations } from "./migrations";

const ORIGIN = "https://gtm.test";
const SECRET = "s".repeat(40);
const cfg = authConfigFromEnv({
  GOOGLE_CLIENT_ID: "client.apps.googleusercontent.com", GOOGLE_CLIENT_SECRET: "gsecret",
  SESSION_SECRET: SECRET, PUBLIC_URL: ORIGIN, ALLOWED_EMAILS: "bryan@example.com, other@example.com",
}).config as AuthConfig;

const member = (over: Partial<Access> = {}): Access => ({
  id: "mb_1", name: "Leonardo", role: "member", kind: "agent", email: null, domains: ["Desks"], avatar: null, enforce: true, ...over,
});

describe("the permission matrix", () => {
  const card = { owner: "Sofia", team: "Leandrive", stage: "idea" as const };
  const owned = { owner: "Leonardo", team: "Leandrive", stage: "idea" as const };
  const domain = { owner: null, team: "Desks", stage: "building" as const };
  const triage = { owner: "Leonardo", team: "Desks", stage: "triage" as const };

  it("lets an owner do everything, and a member create and comment anywhere", () => {
    const owner = member({ role: "owner", kind: "person", name: "Bryan", email: "bryan@example.com" });
    for (const act of ["create", "comment", "triage", "move", "edit", "log", "link", "attach", "settings", "members"] as const) {
      expect(canAct(owner, act, card), act).toBeNull();
    }
    expect(canAct(member(), "create")).toBeNull();
    expect(canAct(member(), "comment", card)).toBeNull();
  });

  it("refuses a member the triage decision, settings and members, even on a card they own", () => {
    expect(canAct(member(), "triage", triage)).toMatch(/owner accepts/);
    expect(canAct(member(), "move", triage)).toMatch(/owner accepts/);
    expect(canAct(member(), "settings")).toMatch(/owner changes settings/);
    expect(canAct(member(), "members")).toMatch(/owner changes members/);
  });

  it("lets a member move and update a card assigned to them or in a domain they own, and no other card", () => {
    expect(ownsCard(member(), owned)).toBe(true);
    expect(ownsCard(member(), domain)).toBe(true);
    expect(ownsCard(member(), { owner: "leonardo", team: "Job search" })).toBe(true);
    expect(ownsCard(member(), card)).toBe(false);
    for (const act of ["move", "edit", "log", "link", "attach"] as const) {
      expect(canAct(member(), act, owned), act).toBeNull();
      expect(canAct(member(), act, domain), act).toBeNull();
      expect(canAct(member(), act, card), act).toMatch(/someone else/);
    }
  });

  it("refuses an agent the members action even when the row says owner", () => {
    const agentOwner = member({ role: "owner", kind: "agent" });
    expect(canAct(agentOwner, "members")).toMatch(/owner changes members/);
    expect(canAct(agentOwner, "triage", triage)).toBeNull();
    expect(canAct(member({ role: "owner", kind: "person", name: "Bryan" }), "members")).toBeNull();
  });

  it("refuses a member the score and the decision note while a card is in triage", () => {
    expect(triageFieldError(member(), { stage: "triage" }, ["impact"])).toMatch(/score or the decision/);
    expect(triageFieldError(member(), { stage: "triage" }, ["decision_note"])).toMatch(/score or the decision/);
    expect(triageFieldError(member(), { stage: "triage" }, ["title"])).toBeNull();
    expect(triageFieldError(member(), { stage: "idea" }, ["impact"])).toBeNull();
    expect(triageFieldError(member({ role: "owner", name: "Bryan" }), { stage: "triage" }, ["impact"])).toBeNull();
  });

  it("does not enforce the matrix for the shared key or before an owner exists", () => {
    expect(canAct(member({ enforce: false, role: "member" }), "triage", triage)).toBeNull();
    expect(canAct(member({ enforce: false }), "settings")).toBeNull();
  });
});

/* ----------------------------------------------------------------- the API */

const SESSION = "__Host-bl_session";
const session = (email = "bryan@example.com", name = "Bryan Acevedo") =>
  ({ [SESSION]: sign(SECRET, "session", { sub: "g-1", email, name, exp: Math.floor(Date.now() / 1000) + SESSION_SECONDS }) });

let demoDb: Db, realDb: Db, app: ReturnType<typeof createHosted>;
const cookie = (c: Record<string, string>) => Object.entries(c).map(([k, v]) => `${k}=${v}`).join("; ");
const send = (method: string, path: string, body: unknown, headers: Record<string, string> = {}, cookies: Record<string, string> = {}) =>
  app.request(`${ORIGIN}${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { "content-type": "application/json", origin: ORIGIN, cookie: cookie(cookies), ...headers } });
const get = (path: string, headers: Record<string, string> = {}, cookies: Record<string, string> = {}) =>
  app.request(`${ORIGIN}${path}`, { headers: { cookie: cookie(cookies), ...headers } });
const item = (title: string, team: string, stage = "triage", owner: string | null = null) =>
  realDb.query("INSERT INTO items (id, title, problem, team, requester, stage, owner) VALUES ($1, $2, 'p', $3, 'r', $4::stage, $5)", [`bl_${title}`, title, team, stage, owner]);
const stageOf = async (title: string) => (await realDb.query<{ stage: string; title: string }>("SELECT stage::text AS stage, title FROM items WHERE id = $1", [`bl_${title}`]))[0];
const hashOf = (key: string) => createHash("sha256").update(key).digest("hex");

beforeAll(async () => {
  demoDb = await pglite(); realDb = await pglite();
  for (const d of [demoDb, realDb]) await migrate(d, allMigrations());
  await demoDb.query("INSERT INTO items (id, title, problem, team, requester) VALUES ('demo1', 'DEMO-SAMPLE', 'p', 'Sales', 'r')");
  app = createHosted({ demoDb, realDb: async () => realDb, auth: cfg, writeKey: "team-key", signinHtml: "<html>SIGNIN</html>" });
});
afterAll(async () => { await demoDb.close(); await realDb.close(); });

describe("the demo is unchanged", () => {
  it("still accepts a request with no members and no key", async () => {
    const res = await send("POST", "/api/items/demo1/move", { to: "idea" }, { "x-actor": "Visitor" });
    expect(res.status).toBe(200);
    expect((await demoDb.query<{ stage: string }>("SELECT stage::text AS stage FROM items WHERE id = 'demo1'"))[0].stage).toBe("idea");
    const state = await (await get("/api/state")).json() as { meta: { space: string; access?: unknown } };
    expect(state.meta.space).toBe("demo");
    expect(state.meta.access).toBeUndefined();
    expect((await send("POST", "/api/members", { name: "X", kind: "agent", role: "member" }, { "x-actor": "Visitor" })).status).toBe(403);
  });
});

describe("before the first owner", () => {
  it("still lets an allowlisted person decide in triage, under their Google name", async () => {
    await item("early", "Desks");
    const res = await send("POST", "/api/items/bl_early/move", { to: "idea" }, { "x-actor": "Not Bryan" }, session());
    expect(res.status).toBe(200);
    const ev = (await realDb.query<{ actor: string; member_id: string | null }>("SELECT actor, member_id FROM events WHERE item_id = 'bl_early' ORDER BY at DESC LIMIT 1"))[0];
    expect(ev.actor).toBe("Bryan Acevedo");
    expect(ev.member_id).toBeNull();
  });
});

describe("members and keys", () => {
  let leonardo = "", sofia = "", leoId = "", sofiaId = "";

  it("creates an owner and an agent from the shared key, stores only the hash, and shows the secret once", async () => {
    const owner = await send("POST", "/api/members", { name: "Bryan", kind: "person", role: "owner", email: "Bryan@Example.com", domains: [] }, { "x-write-key": "team-key", "x-actor": "Bryan" });
    expect(owner.status).toBe(201);
    const agent = await send("POST", "/api/members", { name: "Leonardo", kind: "agent", role: "member", domains: ["Desks"] }, { "x-write-key": "team-key", "x-actor": "Bryan" });
    expect(agent.status).toBe(201);
    const body = await agent.json() as { member: { id: string }; key?: string };
    leoId = body.member.id;
    expect(body.key).toBeUndefined();
    const made = await send("POST", `/api/members/${leoId}/key`, {}, { "x-write-key": "team-key", "x-actor": "Bryan" });
    expect(made.status).toBe(201);
    const key = await made.json() as { key: string; prefix: string };
    leonardo = key.key;
    expect(key.prefix).toBe(leonardo.slice(0, 8));
    expect(leonardo.startsWith("blm_")).toBe(true);
    const rows = await realDb.query<{ key_hash: string; prefix: string }>("SELECT key_hash, prefix FROM member_keys WHERE member_id = $1", [leoId]);
    expect(rows).toEqual([{ key_hash: hashOf(leonardo), prefix: key.prefix }]);
    expect(JSON.stringify(rows)).not.toContain(leonardo);
    const again = await send("GET", "/api/members", undefined, { "x-write-key": "team-key", "x-actor": "Bryan" });
    const list = await again.json() as { members: { name: string; key: { prefix: string } | null }[] };
    expect(list.members.find((m) => m.name === "Leonardo")?.key?.prefix).toBe(key.prefix);
    expect(JSON.stringify(list)).not.toContain(leonardo);

    const other = await send("POST", "/api/members", { name: "Sofia", kind: "agent", role: "member", domains: [] }, { "x-member-key": leonardo });
    expect(other.status).toBe(403);
    const byOwner = await send("POST", "/api/members", { name: "Sofia", kind: "agent", role: "member", domains: ["Job search"] }, { "x-write-key": "team-key", "x-actor": "Bryan" });
    expect(byOwner.status).toBe(201);
    sofiaId = (await byOwner.json() as { member: { id: string } }).member.id;
    const sofiaKey = await send("POST", `/api/members/${sofiaId}/key`, {}, { "x-write-key": "team-key", "x-actor": "Bryan" });
    sofia = (await sofiaKey.json() as { key: string }).key;
  });

  it("refuses a person a key, and a domain that is not in the list", async () => {
    const bryan = (await realDb.query<{ id: string }>("SELECT id FROM members WHERE name = 'Bryan'"))[0].id;
    expect((await send("POST", `/api/members/${bryan}/key`, {}, { "x-write-key": "team-key", "x-actor": "Bryan" })).status).toBe(400);
    expect((await send("POST", "/api/members", { name: "Mateo", kind: "agent", role: "member", domains: ["Not a domain"] }, { "x-write-key": "team-key", "x-actor": "Bryan" })).status).toBe(400);
  });

  it("keeps the shared key as an owner and logs it as script, not as a member", async () => {
    await item("scripted", "Desks");
    const res = await send("POST", "/api/items/bl_scripted/move", { to: "idea" }, { "x-write-key": "team-key", "x-actor": "Importer" });
    expect(res.status).toBe(200);
    const ev = (await realDb.query<{ actor: string; member_id: string | null }>("SELECT actor, member_id FROM events WHERE item_id = 'bl_scripted'"))[0];
    expect(ev.actor).toBe("script: Importer");
    expect(ev.member_id).toBeNull();
    expect((await send("PUT", "/api/settings/accent", { value: "#1D4ED8" }, { "x-write-key": "team-key", "x-actor": "Importer" })).status).toBe(200);
  });

  it("refuses a key that is not an agent key without opening the real database", async () => {
    let opened = 0;
    const gated = createHosted({ demoDb, realDb: async () => { opened += 1; return realDb; }, auth: cfg, writeKey: "team-key", signinHtml: "<html>SIGNIN</html>" });
    const probe = (header: string, value: string) => gated.request(`${ORIGIN}/api/state`, { headers: { [header]: value } });
    expect((await probe("x-member-key", "guess")).status).toBe(401);
    expect((await probe("x-write-key", "guess")).status).toBe(401);
    expect(opened).toBe(0);
    expect((await probe("x-write-key", "team-key")).status).toBe(200);
    expect(opened).toBe(1);
    expect((await probe("x-member-key", "blm_not-a-real-key")).status).toBe(401);
    expect(opened).toBe(2);
  });

  it("refuses a wrong key outright", async () => {
    const res = await send("POST", "/api/items", { title: "nope", problem: "p", requester: "r", team: "Desks" }, { "x-member-key": "blm_nope" });
    expect(res.status).toBe(401);
    expect((await realDb.query("SELECT 1 FROM items WHERE title = 'nope'")).length).toBe(0);
    expect((await demoDb.query("SELECT 1 FROM items WHERE title = 'nope'")).length).toBe(0);
  });

  it("lets an agent file a request and comment, and records the member", async () => {
    const res = await send("POST", "/api/items", { title: "From Leonardo", problem: "The desk export drops rows.", requester: "Leonardo", team: "Desks" }, { "x-member-key": leonardo, "x-actor": "Someone Else" });
    expect(res.status).toBe(201);
    const made = (await res.json() as { item: { id: string; stage: string } }).item;
    expect(made.stage).toBe("triage");
    const ev = (await realDb.query<{ actor: string; member_id: string }>("SELECT actor, member_id FROM events WHERE item_id = $1", [made.id]))[0];
    expect(ev.actor).toBe("Leonardo");
    expect(ev.member_id).toBe(leoId);
    await item("foreign", "Leandrive", "idea", "Bryan");
    const note = await send("POST", "/api/items/bl_foreign/comments", { text: "The column map is in the thread." }, { "x-member-key": leonardo });
    expect(note.status).toBe(201);
    const comment = (await realDb.query<{ actor: string; kind: string; member_id: string }>("SELECT actor, kind, member_id FROM events WHERE item_id = 'bl_foreign' AND kind = 'comment'"))[0];
    expect(comment).toMatchObject({ actor: "Leonardo", kind: "comment", member_id: leoId });
  });

  it("refuses to make an agent an owner", async () => {
    expect((await send("POST", "/api/members", { name: "Genesis", kind: "agent", role: "owner", domains: ["Desks"] }, { "x-write-key": "team-key", "x-actor": "Bryan" })).status).toBe(400);
    expect((await send("PATCH", `/api/members/${leoId}`, { role: "owner" }, { "x-write-key": "team-key", "x-actor": "Bryan" })).status).toBe(400);
    expect((await realDb.query<{ role: string }>("SELECT role FROM members WHERE id = $1", [leoId]))[0].role).toBe("member");
    expect((await realDb.query("SELECT 1 FROM members WHERE name = 'Genesis'")).length).toBe(0);
  });

  it("refuses a member the score and the decision note on a triage card they own", async () => {
    await item("desk-score", "Desks");
    expect((await send("PATCH", "/api/items/bl_desk-score", { impact: 3 }, { "x-member-key": leonardo })).status).toBe(403);
    expect((await send("PATCH", "/api/items/bl_desk-score", { decision_note: "Not this one" }, { "x-member-key": leonardo })).status).toBe(403);
    expect((await send("PATCH", "/api/items/bl_desk-score", { title: "Desk score, clarified" }, { "x-member-key": leonardo })).status).toBe(200);
    const row = (await realDb.query<{ impact: number | null; decision_note: string | null; title: string }>("SELECT impact, decision_note, title FROM items WHERE id = 'bl_desk-score'"))[0];
    expect(row.impact).toBeNull();
    expect(row.decision_note).toBeNull();
    expect(row.title).toBe("Desk score, clarified");
  });

  it("refuses an agent the triage decision on a card they own", async () => {
    await item("desk-ask", "Desks");
    for (const body of [{ to: "idea" }, { to: "declined", note: "Not now" }, { to: "declined", merged_into: "bl_foreign", note: "Same work" }]) {
      const res = await send("POST", "/api/items/bl_desk-ask/move", body, { "x-member-key": leonardo });
      expect(res.status, JSON.stringify(body)).toBe(403);
    }
    expect((await stageOf("desk-ask")).stage).toBe("triage");
    expect((await send("PATCH", "/api/items/bl_desk-ask", { title: "Desk ask, clarified" }, { "x-member-key": leonardo })).status).toBe(200);
  });

  it("lets an agent move and update a card they own, and write the check", async () => {
    await item("desk-build", "Desks", "idea", null);
    expect((await send("POST", "/api/items/bl_desk-build/move", { to: "building" }, { "x-member-key": leonardo })).status).toBe(200);
    expect((await send("PATCH", "/api/items/bl_desk-build", { decision_note: "The export keeps every row." }, { "x-member-key": leonardo })).status).toBe(200);
    expect((await send("POST", "/api/items/bl_desk-build/log", { metric: "Rows kept", value: 40, unit: "rows", date: "2026-12-01" }, { "x-member-key": leonardo })).status).toBe(201);
    const check = await send("POST", "/api/items/bl_desk-build/checks", { name: "Code review", verdict: "pass", note: "Covered the empty file." }, { "x-member-key": leonardo });
    expect(check.status).toBe(201);
    const detail = (await realDb.query<{ detail: string; actor: string; member_id: string }>("SELECT detail, actor, member_id FROM events WHERE item_id = 'bl_desk-build' AND kind = 'logged' ORDER BY at DESC LIMIT 1"))[0];
    expect(detail.detail).toBe("Code review: pass. Covered the empty file.");
    expect(detail.actor).toBe("Leonardo");
    expect(detail.member_id).toBe(leoId);
    await item("named", "Leandrive", "idea", "Leonardo");
    expect((await send("POST", "/api/items/bl_named/move", { to: "building" }, { "x-member-key": leonardo })).status).toBe(200);
  });

  it("refuses an agent another member's card, settings and members", async () => {
    const before = await stageOf("foreign");
    expect((await send("PATCH", "/api/items/bl_foreign", { title: "Taken" }, { "x-member-key": leonardo })).status).toBe(403);
    expect((await send("POST", "/api/items/bl_foreign/move", { to: "building" }, { "x-member-key": leonardo })).status).toBe(403);
    expect((await stageOf("foreign")).title).toBe(before.title);
    expect((await send("PUT", "/api/settings/domains", { value: ["Desks"] }, { "x-member-key": leonardo })).status).toBe(403);
    expect((await send("POST", `/api/members/${sofiaId}/key`, {}, { "x-member-key": leonardo })).status).toBe(403);
    expect((await send("GET", "/api/members", undefined, { "x-member-key": leonardo })).status).toBe(200);
    const mine = await (await get("/api/members", { "x-member-key": leonardo })).json() as { members: { name: string }[] };
    expect(mine.members.map((m) => m.name)).toEqual(["Leonardo"]);
  });

  it("lets the owner decide, and a signed-in owner is the member, not the Google header", async () => {
    const res = await send("POST", "/api/items/bl_desk-ask/move", { to: "idea" }, { "x-actor": "Not Bryan" }, session());
    expect(res.status).toBe(200);
    const ev = (await realDb.query<{ actor: string; member_id: string }>("SELECT actor, member_id FROM events WHERE item_id = 'bl_desk-ask' ORDER BY at DESC LIMIT 1"))[0];
    expect(ev.actor).toBe("Bryan");
    expect(ev.member_id).toBeTruthy();
    const state = await (await get("/api/state", {}, session())).json() as { meta: { access: { role: string; enforce: boolean; member: { name: string } } } };
    expect(state.meta.access).toMatchObject({ role: "owner", enforce: true, member: { name: "Bryan" } });
  });

  it("locks an allowlisted address that has no member row out of writes", async () => {
    const res = await send("POST", "/api/items", { title: "other", problem: "p", requester: "o", team: "Desks" }, {}, session("other@example.com", "Other"));
    expect(res.status).toBe(403);
    expect((await get("/api/state", {}, session("other@example.com", "Other"))).status).toBe(200);
  });

  it("replaces one agent's key and leaves the other's working", async () => {
    const rotated = await send("POST", `/api/members/${leoId}/key`, {}, { "x-write-key": "team-key", "x-actor": "Bryan" });
    const next = (await rotated.json() as { key: string }).key;
    expect(next).not.toBe(leonardo);
    expect((await send("POST", "/api/items/bl_desk-build/comments", { text: "Old key." }, { "x-member-key": leonardo })).status).toBe(401);
    expect((await send("POST", "/api/items/bl_desk-build/comments", { text: "New key." }, { "x-member-key": next })).status).toBe(201);
    expect((await send("POST", "/api/items/bl_desk-build/comments", { text: "Sofia still can comment." }, { "x-member-key": sofia })).status).toBe(201);
    const live = await realDb.query("SELECT 1 FROM member_keys WHERE member_id = $1 AND revoked_at IS NULL", [leoId]);
    expect(live.length).toBe(1);
    expect((await send("DELETE", `/api/members/${sofiaId}/key`, undefined, { "x-write-key": "team-key", "x-actor": "Bryan" })).status).toBe(200);
    expect((await send("POST", "/api/items/bl_desk-build/comments", { text: "Revoked." }, { "x-member-key": sofia })).status).toBe(401);
    expect((await send("POST", "/api/items/bl_desk-build/comments", { text: "Leonardo still can." }, { "x-member-key": next })).status).toBe(201);
  });

  it("refuses to demote or deactivate the last owner", async () => {
    const bryan = (await realDb.query<{ id: string }>("SELECT id FROM members WHERE name = 'Bryan'"))[0].id;
    expect((await send("PATCH", `/api/members/${bryan}`, { role: "member" }, { "x-write-key": "team-key", "x-actor": "Bryan" })).status).toBe(409);
    expect((await send("PATCH", `/api/members/${bryan}`, { active: false }, { "x-write-key": "team-key", "x-actor": "Bryan" })).status).toBe(409);
    expect((await realDb.query<{ role: string }>("SELECT role FROM members WHERE id = $1", [bryan]))[0].role).toBe("owner");
  });

  it("keeps one owner when two are demoted together", async () => {
    const made = await send("POST", "/api/members", { name: "Ana", kind: "person", role: "owner", email: "ana@example.com" }, { "x-write-key": "team-key", "x-actor": "Bryan" });
    expect(made.status).toBe(201);
    const ana = (await made.json() as { member: { id: string } }).member.id;
    const bryan = (await realDb.query<{ id: string }>("SELECT id FROM members WHERE name = 'Bryan'"))[0].id;
    const headers = { "x-write-key": "team-key", "x-actor": "Bryan" };
    const [a, b] = await Promise.all([
      send("PATCH", `/api/members/${bryan}`, { role: "member" }, headers),
      send("PATCH", `/api/members/${ana}`, { role: "member" }, headers),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const left = await realDb.query<{ id: string }>("SELECT id FROM members WHERE role = 'owner' AND active");
    expect(left.length).toBe(1);
  });
});
