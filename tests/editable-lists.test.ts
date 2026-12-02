/* The real space's own domains and touches: editable in Settings, validated on cards. The demo's lists stay fixed. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/server/app";
import { migrate, pglite, type Db } from "../src/server/db";
import { DOMAINS, REAL_TOUCHES, TOUCHES, touchesOf, vocabFor } from "../src/shared/domain";
import { checkList } from "../src/shared/settings";
import { allMigrations } from "./migrations";

let db: Db;
beforeAll(async () => { db = await pglite(); await migrate(db, allMigrations()); });
afterAll(() => db.close());

const H = { "content-type": "application/json", "x-actor": "Bryan" };
const real = () => createApp(() => db, { demo: false });
const demo = () => createApp(() => db, { demo: true });
const make = async (app: ReturnType<typeof real>, team: string, touches: string[] = [], title = "Card") => {
  const r = await app.request("/api/items", { method: "POST", headers: H, body: JSON.stringify({ title, problem: "p", team, requester: "Bryan", touches }) });
  return { status: r.status, item: ((await r.json()) as { item?: { id: string; team: string; touches: string[] } }).item };
};
const put = (app: ReturnType<typeof real>, key: string, value: unknown) => app.request(`/api/settings/${key}`, { method: "PUT", headers: H, body: JSON.stringify({ value }) });
const rename = (app: ReturnType<typeof real>, kind: string, from: string, to: string) => app.request(`/api/lists/${kind}/rename`, { method: "POST", headers: H, body: JSON.stringify({ from, to }) });
const state = async (app: ReturnType<typeof real>) => (await (await app.request("/api/state")).json()) as { meta: { settings: { domains?: string[]; touches?: string[] } }; items: { id: string; team: string; touches: string[] }[] };

describe("list rules", () => {
  it("trims, rejects blanks and case-insensitive duplicates, and keeps at least one domain", () => {
    expect(checkList("touches", [" Revenue ", "Time saved"])).toEqual({ value: ["Revenue", "Time saved"] });
    expect(checkList("touches", ["Revenue", "revenue"])).toHaveProperty("error");
    expect(checkList("touches", [""])).toHaveProperty("error");
    expect(checkList("touches", ["x".repeat(41)])).toHaveProperty("error");
    expect(checkList("domains", [])).toHaveProperty("error");
    expect(checkList("touches", [])).toEqual({ value: [] });
  });
  it("the real space starts with five touches; the demo keeps its own", () => {
    expect(touchesOf([], false)).toEqual([...REAL_TOUCHES]);
    expect(touchesOf([], true)).toEqual([...TOUCHES]);
    expect(touchesOf([{ touches: ["Events Desk"] }], false)).toEqual([...REAL_TOUCHES, "Events Desk"]);
    expect(vocabFor(false, ["A", "B"]).list).toEqual(["A", "B"]);
    expect(vocabFor(true, ["A"]).one).toBe("team");
  });
});

describe("the demo stays fixed", () => {
  it("refuses list edits and renames", async () => {
    expect((await put(demo(), "domains", ["X"])).status).toBe(403);
    expect((await put(demo(), "touches", ["X"])).status).toBe(403);
    expect((await rename(demo(), "domains", "Sales", "Growth")).status).toBe(403);
  });
});

describe("editing the real lists", () => {
  it("adds a domain and a touch, and cards can then use them", async () => {
    const app = real();
    expect((await make(app, "Garage")).status).toBe(400);
    expect((await put(app, "domains", [...DOMAINS, "Garage"])).status).toBe(200);
    expect((await put(app, "touches", [...REAL_TOUCHES, "Morale"])).status).toBe(200);
    const made = await make(app, "Garage", ["Morale", "Nope"]);
    expect(made.status).toBe(201);
    expect(made.item!.touches).toEqual(["Morale"]);
    const s = await state(app);
    expect(s.meta.settings.domains).toContain("Garage");
    expect(s.meta.settings.touches).toContain("Morale");
  });
  it("refuses to remove a value cards still use, and removes an unused one", async () => {
    const app = real();
    const list = (await state(app)).meta.settings.domains!;
    const stuck = await put(app, "domains", list.filter((d) => d !== "Garage"));
    expect(stuck.status).toBe(409);
    expect(((await stuck.json()) as { error: string }).error).toContain("Garage is used by");
    expect((await put(app, "domains", [...list, "Spare"])).status).toBe(200);
    expect((await put(app, "domains", list)).status).toBe(200);
    expect((await state(app)).meta.settings.domains).not.toContain("Spare");
  });
  it("renames a domain and moves its cards, logging each", async () => {
    const app = real();
    const r = await rename(app, "domains", "Garage", "Workshop");
    expect(r.status).toBe(200);
    expect(((await r.json()) as { moved: number }).moved).toBe(1);
    const s = await state(app);
    expect(s.items.some((i) => i.team === "Workshop")).toBe(true);
    expect(s.items.some((i) => i.team === "Garage")).toBe(false);
    expect(s.meta.settings.domains).toContain("Workshop");
    const ev = await db.query<{ detail: string }>("SELECT detail FROM events WHERE detail LIKE '%Garage%'");
    expect(ev.length).toBeGreaterThanOrEqual(2);
  });
  it("renaming a touch onto an existing one merges them on the cards", async () => {
    const app = real();
    const c = await make(app, "Desks", ["Revenue", "Morale"], "Merge me");
    expect((await rename(app, "touches", "Morale", "Revenue")).status).toBe(200);
    const s = await state(app);
    expect(s.items.find((i) => i.id === c.item!.id)!.touches).toEqual(["Revenue"]);
    expect(s.meta.settings.touches).not.toContain("Morale");
    expect(s.meta.settings.touches!.filter((t) => t === "Revenue")).toHaveLength(1);
  });
  it("a card keeps touches it already carries even when they are not in the list", async () => {
    const app = real();
    await db.exec("INSERT INTO items (id, title, problem, team, requester, stage, touches) VALUES ('bl_old', 'Old', 'p', 'Desks', 'Bryan', 'triage', ARRAY['events-desk'])");
    const r = await app.request("/api/items/bl_old", { method: "PATCH", headers: H, body: JSON.stringify({ touches: ["events-desk", "Revenue"] }) });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { item: { touches: string[] } }).item.touches).toEqual(["events-desk", "Revenue"]);
  });
  it("saving the list while a card carries an unlisted value is fine (that value stays offered)", async () => {
    const app = real();
    const cur = (await state(app)).meta.settings.touches!;
    expect((await put(app, "touches", [...cur, "Calm"])).status).toBe(200);
    const r = await app.request("/api/items/bl_old", { method: "PATCH", headers: H, body: JSON.stringify({ touches: ["events-desk"] }) });
    expect(((await r.json()) as { item: { touches: string[] } }).item.touches).toEqual(["events-desk"]);
    expect((await state(app)).meta.settings.touches).not.toContain("events-desk");
  });
  it("renaming onto an existing word in another case merges onto its spelling and keeps the list valid", async () => {
    const app = real();
    await make(app, "Leandrive", [], "Case card");
    expect((await rename(app, "domains", "Leandrive", "desks")).status).toBe(200);
    const s = await state(app);
    expect(s.items.some((i) => i.team === "desks")).toBe(false);
    expect(s.meta.settings.domains).not.toContain("desks");
    expect(s.meta.settings.domains).not.toContain("Leandrive");
    expect((await put(app, "domains", s.meta.settings.domains)).status).toBe(200);
    expect((await put(app, "domains", [...s.meta.settings.domains!, "Leandrive"])).status).toBe(200);
  });
  it("a rename keeps each card's touch order, and moves a domain's glyph with it", async () => {
    const app = real();
    const c = await make(app, "Desks", ["Revenue", "Learning", "Time saved"], "Order card");
    expect((await rename(app, "touches", "Learning", "Learn")).status).toBe(200);
    expect((await state(app)).items.find((i) => i.id === c.item!.id)!.touches).toEqual(["Revenue", "Learn", "Time saved"]);
    await db.query("INSERT INTO settings (key, value) VALUES ('team_glyphs', $1::text::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", [JSON.stringify({ "Job search": "bolt" })]);
    expect((await rename(app, "domains", "Job search", "Hunt")).status).toBe(200);
    const g = await db.query<{ v: Record<string, string> }>("SELECT value AS v FROM settings WHERE key = 'team_glyphs'");
    expect(g[0].v).toEqual({ Hunt: "bolt" });
  });
  it("renaming to the same name changes nothing, and a case-only list edit that strands cards is refused", async () => {
    const app = real();
    const r = await rename(app, "domains", "Desks", "Desks");
    expect(((await r.json()) as { moved: number }).moved).toBe(0);
    const list = (await state(app)).meta.settings.domains!;
    expect((await put(app, "domains", list.map((d) => (d === "Desks" ? "desks" : d)))).status).toBe(409);
  });
  it("rejects renaming something that is not there and a blank name", async () => {
    const app = real();
    expect((await rename(app, "touches", "Ghost", "X")).status).toBe(404);
    expect((await rename(app, "touches", "Revenue", " ")).status).toBe(400);
    expect((await rename(app, "colors", "a", "b")).status).toBe(404);
  });
});
