/* An agent's key. The plaintext is shown once and never stored; the database keeps the SHA-256 only. */

import { createHash, randomBytes } from "node:crypto";

export const hashKey = (key: string) => createHash("sha256").update(key).digest("hex");

/** A new secret: `blm_` and 32 random bytes. `prefix` is what the Members screen can show afterwards. */
export function newMemberKey(): { key: string; prefix: string; hash: string } {
  const key = `blm_${randomBytes(32).toString("base64url")}`;
  return { key, prefix: key.slice(0, 8), hash: hashKey(key) };
}
