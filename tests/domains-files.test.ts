/* Domains in the real space (the demo keeps teams) and attachments (private files on real cards, none in the demo). */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/server/app";
import { migrate, pglite, type Db } from "../src/server/db";
import { memoryStore } from "../src/server/files";
import { seedSql } from "../src/server/seed";
import { cleanName, sniff, MAX_FILES_PER_CARD } from "../src/shared/attachments";
import { DOMAINS, TEAMS, teamsOf, vocabFor } from "../src/shared/domain";
import { allMigrations } from "./migrations";

let db: Db;
beforeAll(async () => { db = await pglite(); await migrate(db, allMigrations()); });
afterAll(() => db.close());

const H = { "content-type": "application/json", "x-actor": "Bryan" };
const body = (team: string, title = "Request") => JSON.stringify({ title, problem: "A problem", team, requester: "Bryan" });
const bytes = (...b: number[]) => new Uint8Array(b);
const ascii = (s: string, pad = 0) => new Uint8Array([...s].map((c) => c.charCodeAt(0)).concat(Array(pad).fill(0)));
const JPEG = bytes(0xff, 0xd8, 0xff, 0xe0, 1, 2, 3);
const PNG = bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0);
const PDF = ascii("%PDF-1.7\n1 0 obj");
const zip = (inner: string) => new Uint8Array([0x50, 0x4b, 0x03, 0x04, ...ascii(inner)]);

describe("domains", () => {
  it("the demo keeps its teams, the real space takes its domains", async () => {
    expect(vocabFor(true)).toMatchObject({ one: "team", many: "teams", list: TEAMS });
    expect(vocabFor(false)).toMatchObject({ one: "domain", many: "domains", list: DOMAINS });
    const demo = createApp(() => db, { demo: true }), real = createApp(() => db, { demo: false });
    expect((await demo.request("/api/items", { method: "POST", headers: H, body: body("Sales") })).status).toBe(201);
    expect((await demo.request("/api/items", { method: "POST", headers: H, body: body("Desks") })).status).toBe(400);
    expect((await real.request("/api/items", { method: "POST", headers: H, body: body("Desks") })).status).toBe(201);
    const refused = await real.request("/api/items", { method: "POST", headers: H, body: body("Sales") });
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { error: string }).error).toBe("Pick the domain this belongs to.");
  });
  it("edits a card's domain in the real space only to a listed domain, and logs it as a domain", async () => {
    const real = createApp(() => db, { demo: false });
    const { item } = (await (await real.request("/api/items", { method: "POST", headers: H, body: body("Desks", "Edit me") })).json()) as { item: { id: string } };
    expect((await real.request(`/api/items/${item.id}`, { method: "PATCH", headers: H, body: JSON.stringify({ team: "Sales" }) })).status).toBe(400);
    expect((await real.request(`/api/items/${item.id}`, { method: "PATCH", headers: H, body: JSON.stringify({ team: "Job search" }) })).status).toBe(200);
    const ev = await db.query<{ detail: string }>("SELECT detail FROM events WHERE item_id = $1 AND kind = 'edited'", [item.id]);
    expect(ev.map((e) => e.detail)).toContain("Changed domain");
  });
  it("offers the space's own list first, then any value a card still holds", () => {
    expect(teamsOf([{ team: "Shared world" }], DOMAINS)).toEqual([...DOMAINS, "Shared world"]);
    expect(teamsOf([{ team: "Sales" }])).toEqual([...TEAMS]);
  });
});

describe("recognising a file by its bytes", () => {
  it("accepts the common kinds", () => {
    expect(sniff(JPEG, "x.jpg")).toEqual({ type: "image/jpeg" });
    expect(sniff(PNG, "x.bin")).toEqual({ type: "image/png" }); // the name does not decide
    expect(sniff(PDF, "x.pdf")).toEqual({ type: "application/pdf" });
    expect(sniff(ascii("GIF89a....."), "a.gif")).toEqual({ type: "image/gif" });
    expect(sniff(new Uint8Array([...ascii("RIFF"), 0, 0, 0, 0, ...ascii("WEBP")]), "a.webp")).toEqual({ type: "image/webp" });
    expect(sniff(new Uint8Array([0, 0, 0, 24, ...ascii("ftypheic"), 0, 0]), "IMG.HEIC")).toEqual({ type: "image/heic" });
    expect(sniff(zip("[Content_Types].xml word/document.xml"), "brief.docx")).toMatchObject({ type: expect.stringContaining("wordprocessingml") });
    expect(sniff(zip("[Content_Types].xml"), "t.xlsx")).toMatchObject({ type: expect.stringContaining("spreadsheetml") });
    expect(sniff(ascii("a,b\n1,2\n"), "t.csv")).toEqual({ type: "text/csv; charset=utf-8" });
    expect(sniff(ascii("# notes\n"), "n.md")).toEqual({ type: "text/markdown; charset=utf-8" });
  });
  it("refuses what is not allowed, whatever the file is called", () => {
    for (const [b, n] of [
      [ascii("<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>"), "a.svg"],
      [ascii("<!doctype html><script>1</script>"), "a.html"],
      [ascii("<!doctype html><script>1</script>"), "a.txt.html"],
      [bytes(0x4d, 0x5a, 0x90, 0), "a.pdf"],            // an executable renamed to .pdf
      [zip("hello.txt"), "a.docx"],                       // a plain zip renamed to .docx
      [zip("[Content_Types].xml"), "a.zip"],
      [new Uint8Array(), "empty.txt"],
      [bytes(0x41, 0, 0x42), "bin.txt"],                  // NUL in a "text" file
      [new Uint8Array([0, 0, 0, 24, ...ascii("ftypmp42")]), "v.mp4"],
    ] as [Uint8Array, string][]) expect(sniff(b, n), n).toHaveProperty("error");
  });
  it("cleans names: no folders, no control characters, bounded", () => {
    expect(cleanName("../../etc/passwd")).toBe("passwd");
    expect(cleanName('a"b\r\nc.png')).toBe("abc.png");
    expect(cleanName("C:\\Users\\x\\scan.pdf")).toBe("scan.pdf");
    expect(cleanName("a".repeat(300) + ".pdf").length).toBeLessThanOrEqual(120);
    expect(cleanName("   ")).toBe("");
  });
});

describe("attachments in the real space", () => {
  const store = memoryStore();
  const real = createApp(() => db, { demo: false, files: store });
  const up = (id: string, name: string, data: Uint8Array, headers: Record<string, string> = {}) =>
    real.request(`/api/items/${id}/attachments?name=${encodeURIComponent(name)}`, { method: "PUT", headers: { "x-actor": "Bryan", "content-length": String(data.byteLength), ...headers }, body: data });
  const card = async (title: string) => ((await (await real.request("/api/items", { method: "POST", headers: H, body: body("Desks", title) })).json()) as { item: { id: string } }).item.id;

  it("stores a file privately, lists its details in the state (never the bytes), and serves it with safe headers", async () => {
    const id = await card("With files");
    const res = await up(id, "Scan 1.png", PNG);
    expect(res.status).toBe(201);
    const { attachment } = (await res.json()) as { attachment: { id: string; name: string; content_type: string; size: number } };
    expect(attachment).toMatchObject({ name: "Scan 1.png", content_type: "image/png", size: PNG.byteLength });
    expect(store.keys()).toHaveLength(1);
    const state = (await (await real.request("/api/state")).json()) as { attachments: Record<string, unknown>[]; meta: { attachmentsOn: boolean } };
    expect(state.meta.attachmentsOn).toBe(true);
    expect(state.attachments.find((a) => a.id === attachment.id)).toBeDefined();
    expect(JSON.stringify(state.attachments)).not.toContain("storage_key");
    const get = await real.request(`/api/attachments/${attachment.id}`);
    expect(get.status).toBe(200);
    expect(get.headers.get("content-type")).toBe("image/png");
    expect(get.headers.get("content-disposition")).toMatch(/^inline;/);
    expect(get.headers.get("x-content-type-options")).toBe("nosniff");
    expect(get.headers.get("content-security-policy")).toContain("sandbox");
    expect(get.headers.get("cache-control")).toBe("private, no-store");
    expect(new Uint8Array(await get.arrayBuffer())).toEqual(PNG);
    const ev = await db.query<{ detail: string }>("SELECT detail FROM events WHERE item_id = $1", [id]);
    expect(ev.map((e) => e.detail)).toContain("Added the file Scan 1.png");
  });
  it("offers documents only as downloads", async () => {
    const id = await card("Doc");
    const { attachment } = (await (await up(id, "Brief.pdf", PDF)).json()) as { attachment: { id: string } };
    const get = await real.request(`/api/attachments/${attachment.id}`);
    expect(get.headers.get("content-disposition")).toMatch(/^attachment;/);
  });
  it("refuses a kind that is not allowed, a file that is too big, and a sixth file", async () => {
    const id = await card("Limits");
    expect((await up(id, "x.svg", ascii("<svg onload=alert(1)>"))).status).toBe(415);
    expect((await up(id, "big.pdf", PDF, { "content-length": String(11 * 1024 * 1024) })).status).toBe(413);
    for (let i = 0; i < MAX_FILES_PER_CARD; i++) expect((await up(id, `f${i}.png`, PNG)).status).toBe(201);
    const sixth = await up(id, "f6.png", PNG);
    expect(sixth.status).toBe(409);
    expect(store.keys().length).toBe((await db.query("SELECT 1 FROM attachments")).length); // a refused file leaves no stray bytes
  });
  it("removes the row and the stored bytes, and logs it", async () => {
    const id = await card("Remove");
    const { attachment } = (await (await up(id, "gone.png", PNG)).json()) as { attachment: { id: string } };
    const before = store.keys().length;
    expect((await real.request(`/api/attachments/${attachment.id}`, { method: "DELETE", headers: H })).status).toBe(200);
    expect(store.keys().length).toBe(before - 1);
    expect((await real.request(`/api/attachments/${attachment.id}`)).status).toBe(404);
    const ev = await db.query<{ detail: string }>("SELECT detail FROM events WHERE item_id = $1", [id]);
    expect(ev.map((e) => e.detail)).toContain("Removed the file gone.png");
  });
  it("needs a name for who is writing, like every other write", async () => {
    const id = await card("Anon");
    expect((await real.request(`/api/items/${id}/attachments?name=a.png`, { method: "PUT", headers: { "content-length": "10" }, body: PNG })).status).toBe(400);
  });
  it("says so when no file store is set up", async () => {
    const none = createApp(() => db, { demo: false });
    const id = await card("No store");
    const res = await none.request(`/api/items/${id}/attachments?name=a.png`, { method: "PUT", headers: { "x-actor": "B", "content-length": "10" }, body: PNG });
    expect(res.status).toBe(503);
    expect(((await (await none.request("/api/state")).json()) as { meta: { attachmentsOn: boolean } }).meta.attachmentsOn).toBe(false);
  });
});

describe("attachments in the demo", () => {
  it("stores nothing, serves nothing, and leaves the state as it was", async () => {
    const store = memoryStore();
    const demo = createApp(() => db, { demo: true, files: store });
    const [row] = await db.query<{ id: string }>("SELECT id FROM items LIMIT 1");
    const res = await demo.request(`/api/items/${row.id}/attachments?name=a.png`, { method: "PUT", headers: { "x-actor": "Visitor", "content-length": String(PNG.byteLength) }, body: PNG });
    expect(res.status).toBe(403);
    expect(store.keys()).toHaveLength(0);
    // Even with a real file's id in the same database and bucket, the demo never reads it.
    await store.put("att_x", PNG);
    await db.query("INSERT INTO attachments (id, item_id, name, content_type, size, storage_key, created_by) VALUES ('att_real', $1, 'p.png', 'image/png', 10, 'att_x', 'B')", [row.id]);
    expect((await demo.request("/api/attachments/att_real")).status).toBe(404);
    expect((await demo.request("/api/attachments/att_real", { method: "DELETE", headers: H })).status).toBe(403);
    const state = (await (await demo.request("/api/state")).json()) as Record<string, unknown> & { meta: Record<string, unknown> };
    expect(state).not.toHaveProperty("attachments");
    expect(state.meta).not.toHaveProperty("attachmentsOn");
  });
  it("the nightly reload still works with the table in place", async () => {
    await db.exec(seedSql());
    expect((await db.query("SELECT 1 FROM attachments")).length).toBe(0);
  });
});

describe("review fixes", () => {
  it("offers a stored file under the extension its bytes call for", async () => {
    const { nameFor } = await import("../src/shared/attachments");
    expect(nameFor("x.html", "image/png")).toBe("x.png");
    expect(nameFor("photo.jpeg", "image/jpeg")).toBe("photo.jpeg");
    expect(nameFor("noext", "application/pdf")).toBe("noext.pdf");
    expect(nameFor("t.csv", "text/csv; charset=utf-8")).toBe("t.csv");
  });
  it("loads the real state before migration 0006 has run, and only when files are on", async () => {
    const old = await pglite();
    await migrate(old, allMigrations().filter((m) => !m.name.startsWith("0006")));
    const on = createApp(() => old, { demo: false, files: memoryStore() });
    const res = await on.request("/api/state");
    expect(res.status).toBe(200);
    expect(((await res.json()) as { attachments: unknown[] }).attachments).toEqual([]);
    const off = createApp(() => old, { demo: false });
    expect(((await (await off.request("/api/state")).json()) as Record<string, unknown>)).not.toHaveProperty("attachments");
    await old.close();
  });
});

describe("the live relabel mapping", () => {
  it("names only listed domains, and the seven are in order", async () => {
    const { readFileSync } = await import("node:fs");
    const map = JSON.parse(readFileSync(new URL("../scripts/domain-mapping.json", import.meta.url), "utf8")) as Record<string, string>;
    expect(DOMAINS).toEqual(["Desks", "GTM Backlog", "Job search", "Leandrive", "Portfolio and content", "Terms of the World", "Ways of working"]);
    for (const [id, d] of Object.entries(map)) expect(DOMAINS as readonly string[], id).toContain(d);
    expect(map.bl_193).toBe("Terms of the World");
    expect(Object.values(map).filter((d) => d === "Ways of working")).toHaveLength(6);
    const script = readFileSync(new URL("../scripts/relabel-domains.mjs", import.meta.url), "utf8");
    for (const d of DOMAINS) expect(script).toContain(`"${d}"`);
  });
});
