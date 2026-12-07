/* Parked (Bryan, 2026-12-07): work that waits on something. The rules, the Board's fourth column, and the API keeping
   what was done with the dated reason. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/server/app";
import { migrate, pglite, type Db } from "../src/server/db";
import { BOARD, canLogResults, canMove, hasWork, label, moveError } from "../src/shared/domain";
import { columnsOf, stageStep } from "../src/app/board-logic";
import { planMove } from "../src/app/forms";
import { allMigrations } from "./migrations";

describe("the Parked rules", () => {
  it("is reached from Idea and Building and leaves for Idea, Building or Declined", () => {
    expect(canMove("idea", "parked")).toBe(true);
    expect(canMove("building", "parked")).toBe(true);
    for (const to of ["idea", "building", "declined"] as const) expect(canMove("parked", to), to).toBe(true);
    for (const to of ["triage", "live", "retired"] as const) expect(canMove("parked", to), to).toBe(false);
    expect(canMove("triage", "parked")).toBe(false);
    expect(canMove("live", "parked")).toBe(false);
  });
  it("needs what it is waiting on", () => {
    expect(moveError({ stage: "building", system_url: null }, "parked")).toMatch(/waiting on/);
    expect(moveError({ stage: "building", system_url: null }, "parked", { note: "  " })).toMatch(/waiting on/);
    expect(moveError({ stage: "building", system_url: null }, "parked", { note: "His answer" })).toBeNull();
  });
  it("is a word, keeps its work, and takes no results", () => {
    expect(label("parked")).toBe("Parked");
    expect(hasWork({ stage: "parked", live_at: null })).toBe(true);
    expect(canLogResults("parked")).toBe(false);
  });
  it("asks for the reason before the move", () => {
    const item = { id: "x", stage: "building", system_url: null } as never;
    expect(planMove(item, "parked")).toMatchObject({ to: "parked", mode: "park" });
  });
});

describe("the Board with Parked", () => {
  const base = { title: "t", problem: "p", team: "Sales", requester: "r", touches: [], link: null, owner: null, impact: null, reach: null, confidence: null, effort_days: null,
    scored_at: null, scored_by: null, system_url: null, target_date: null, decision_note: null, merged_into: null, live_at: null,
    created_at: "2026-11-01T00:00:00Z", updated_at: "2026-11-01T00:00:00Z", stage_changed_at: "2026-11-01T00:00:00Z" };
  it("shows four columns in the order Idea, Parked, Building, Live", () => {
    expect(BOARD).toEqual(["idea", "parked", "building", "live"]);
    const p = { ...base, id: "p", stage: "parked" } as never;
    const cols = columnsOf([p], null);
    expect(Object.keys(cols)).toEqual(BOARD);
    expect(cols.parked).toEqual([p]);
  });
  it("keeps arrow keys on the build flow, and steps a parked card back to Idea or on to Building", () => {
    expect(stageStep("idea", 1)).toBe("building");
    expect(stageStep("building", -1)).toBe("idea");
    expect(stageStep("parked", 1)).toBe("building");
    expect(stageStep("parked", -1)).toBe("idea");
  });
});

let db: Db, app: ReturnType<typeof createApp>;
const j = async (res: Response) => (await res.json()) as any; // eslint-disable-line @typescript-eslint/no-explicit-any
const move = (id: string, body: unknown) => app.request(`/api/items/${id}/move`, { method: "POST", headers: { "content-type": "application/json", "x-actor": "Sam" }, body: JSON.stringify(body) });

beforeAll(async () => {
  db = await pglite();
  await migrate(db, allMigrations());
  app = createApp(() => db, { demo: false });
  await db.query("INSERT INTO items (id, title, problem, team, requester, stage, decision_note) VALUES ('b1', 't', 'p', 'Sales', 'r', 'building', 'Drafted the rules.')");
  await db.query("INSERT INTO items (id, title, problem, team, requester, stage) VALUES ('i1', 't', 'p', 'Sales', 'r', 'idea')");
});
afterAll(() => db.close());

describe("POST /api/items/:id/move to Parked", () => {
  it("refuses without a reason and changes nothing", async () => {
    const res = await move("b1", { to: "parked" });
    expect(res.status).toBe(409);
    const [row] = await db.query<{ stage: string }>("SELECT stage::text AS stage FROM items WHERE id = 'b1'");
    expect(row.stage).toBe("building");
  });
  it("keeps what was done and adds the dated reason, and the event says why", async () => {
    const res = await move("b1", { to: "parked", note: "Waits on his answer." });
    expect(res.status).toBe(200);
    const item = (await j(res)).item;
    const today = new Date().toISOString().slice(0, 10);
    expect(item.stage).toBe("parked");
    expect(item.decision_note).toBe(`Drafted the rules.\n\nParked ${today}: Waits on his answer.`);
    const [ev] = await db.query<{ kind: string; detail: string }>("SELECT kind, detail FROM events WHERE item_id = 'b1' ORDER BY at DESC LIMIT 1");
    expect(ev).toEqual({ kind: "moved", detail: "Building → Parked: Waits on his answer." });
  });
  it("parks an idea that had no note, and resumes it into Building", async () => {
    const parked = (await j(await move("i1", { to: "parked", note: "After the event." }))).item;
    expect(parked.decision_note).toMatch(/^Parked \d{4}-\d{2}-\d{2}: After the event\.$/);
    const back = await move("i1", { to: "building" });
    expect(back.status).toBe(200);
    expect((await j(back)).item.decision_note).toBe(parked.decision_note);
  });
});
