/* Where attachment bytes live. A tiny interface so the Worker (Cloudflare R2), Node (a folder) and tests (memory) can differ.
   Nothing here makes an address: a file is read only through the API, behind the same sign-in as every other route. */

import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

export interface BlobStore {
  put(key: string, bytes: Uint8Array): Promise<void>;
  get(key: string): Promise<Uint8Array | ReadableStream | null>;
  delete(key: string): Promise<void>;
}

/** The part of a Cloudflare R2 bucket binding this app uses (the Worker's `FILES`). */
export interface R2Like {
  put(key: string, value: Uint8Array): Promise<unknown>;
  get(key: string): Promise<{ body: ReadableStream } | null>;
  delete(key: string): Promise<void>;
}
export const r2Store = (bucket: R2Like): BlobStore => ({
  put: async (k, b) => { await bucket.put(k, b); },
  get: async (k) => (await bucket.get(k))?.body ?? null,
  delete: (k) => bucket.delete(k),
});

export const memoryStore = (): BlobStore & { keys(): string[] } => {
  const m = new Map<string, Uint8Array>();
  return { put: async (k, b) => { m.set(k, b); }, get: async (k) => m.get(k) ?? null, delete: async (k) => { m.delete(k); }, keys: () => [...m.keys()] };
};

/** Keys are made by the server (`att_` and hex), so no path can escape the folder; anything else is refused. */
const SAFE = /^[a-z0-9_]+$/;
export const folderStore = (dir: string): BlobStore => {
  mkdirSync(dir, { recursive: true });
  const path = (k: string) => { if (!SAFE.test(k)) throw new Error("Bad file key."); return join(dir, k); };
  return {
    put: async (k, b) => { writeFileSync(path(k), b); },
    get: async (k) => (existsSync(path(k)) ? new Uint8Array(readFileSync(path(k))) : null),
    delete: async (k) => { rmSync(path(k), { force: true }); },
  };
};
