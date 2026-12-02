/* Attachments: what a card may carry, and how a file is recognised. Pure functions, no I/O, shared by the API (which decides) and the
   app (which only warns early). The server never trusts the name or the type the browser sends: a file is what its first bytes say. */

export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_FILES_PER_CARD = 5;
export const MAX_TOTAL_BYTES = 200 * 1024 * 1024;

export interface Attachment { id: string; item_id: string; name: string; content_type: string; size: number; created_at: string; created_by: string }

/** Kinds a browser may draw in a page. Everything else is only ever offered as a download. */
export const INLINE_TYPES = ["image/jpeg", "image/png", "image/gif", "image/webp"] as const;
export const isInline = (type: string) => (INLINE_TYPES as readonly string[]).includes(type);

const OOXML: Record<string, string> = {
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};
const TEXT: Record<string, string> = { txt: "text/plain; charset=utf-8", csv: "text/csv; charset=utf-8", md: "text/markdown; charset=utf-8" };

/** The file picker's accept list (a hint; the server decides). */
export const ACCEPT = "image/jpeg,image/png,image/gif,image/webp,image/heic,image/heif,.heic,.heif,.pdf,.docx,.xlsx,.pptx,.txt,.csv,.md";
export const ALLOWED_WORDS = "photos and images (JPG, PNG, GIF, WebP, HEIC), PDF, Word, Excel, PowerPoint, text, CSV and Markdown";

const at = (b: Uint8Array, i: number, s: string) => s.split("").every((ch, k) => b[i + k] === ch.charCodeAt(0));
const extOf = (name: string) => (name.includes(".") ? name.split(".").pop()!.toLowerCase() : "");

/** A safe display name: no folders, no control characters, at most 120 characters. */
export function cleanName(raw: string): string {
  const base = raw.split(/[\\/]/).pop() ?? "";
  const s = base.replace(/[\u0000-\u001f\u007f"<>|:*?]/g, "").replace(/\s+/g, " ").trim().replace(/^\.+/, "");
  if (s.length <= 120) return s;
  const ext = extOf(s), room = 120 - (ext ? ext.length + 1 : 0);
  return s.slice(0, room) + (ext ? "." + ext : "");
}

/** What a file is, from its bytes (and, for zips and text, its extension), or an error in words. `bytes` is the whole file. */
export function sniff(bytes: Uint8Array, name: string): { type: string } | { error: string } {
  const ext = extOf(name);
  const b = bytes;
  if (b.length === 0) return { error: "That file is empty." };
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { type: "image/jpeg" };
  if (at(b, 1, "PNG") && b[0] === 0x89 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return { type: "image/png" };
  if (at(b, 0, "GIF87a") || at(b, 0, "GIF89a")) return { type: "image/gif" };
  if (at(b, 0, "RIFF") && at(b, 8, "WEBP")) return { type: "image/webp" };
  if (at(b, 4, "ftyp")) {
    const brand = String.fromCharCode(b[8], b[9], b[10], b[11]);
    if (["heic", "heix", "hevc", "hevx", "heim", "heis", "mif1", "msf1"].includes(brand)) return { type: brand === "mif1" || brand === "msf1" ? "image/heif" : "image/heic" };
    return { error: `That kind of file is not allowed here. Allowed: ${ALLOWED_WORDS}.` };
  }
  if (at(b, 0, "%PDF-")) return { type: "application/pdf" };
  if (b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04) {
    const type = OOXML[ext];
    if (!type) return { error: `That kind of file is not allowed here. Allowed: ${ALLOWED_WORDS}.` };
    // An Office file is a zip that holds [Content_Types].xml; a zip renamed to .docx does not pass.
    const marker = "[Content_Types].xml";
    const hay = typeof Buffer !== "undefined" ? Buffer.from(b.buffer, b.byteOffset, b.byteLength).includes(marker) : new TextDecoder("latin1").decode(b).includes(marker);
    return hay ? { type } : { error: "That file does not look like a real Office document." };
  }
  if (TEXT[ext]) {
    const head = b.subarray(0, 8192);
    for (const c of head) if (c === 0 || (c < 9) || (c > 13 && c < 32 && c !== 27)) return { error: "That file does not look like plain text." };
    return { type: TEXT[ext] };
  }
  return { error: `That kind of file is not allowed here. Allowed: ${ALLOWED_WORDS}.` };
}

/** The name a stored file is offered under: its own name with the extension its bytes call for, so a PNG called x.html never saves as a web page. */
export function nameFor(name: string, type: string): string {
  const want: Record<string, string[]> = { "image/jpeg": ["jpg", "jpeg"], "image/png": ["png"], "image/gif": ["gif"], "image/webp": ["webp"], "image/heic": ["heic"], "image/heif": ["heif", "heic"], "application/pdf": ["pdf"] };
  for (const [k, v] of Object.entries(OOXML)) want[v] = [k];
  const ok = want[type];
  if (!ok) return name; // text kinds were already matched to their extension
  const e = extOf(name);
  return ok.includes(e) ? name : `${e ? name.slice(0, -(e.length + 1)) : name}.${ok[0]}`;
}

export const prettySize = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);
