/* Who a real-space credential is. The demo never calls this. A key is looked up by its hash; a Google session by email. */

import type { Db } from "./db.ts";
import { hashKey } from "./keys.ts";
import type { Access, MemberKind, Role } from "../shared/roles.ts";

interface Row { id: string; name: string; email: string | null; kind: string; role: string; domains: unknown; avatar: string | null }

const domainsOf = (v: unknown): string[] => (Array.isArray(v) ? v.filter((d): d is string => typeof d === "string") : []);
const roleOf = (v: string): Role => (v === "owner" ? "owner" : "member");
const kindOf = (v: string): MemberKind => (v === "agent" ? "agent" : "person");

function asAccess(row: Row, enforce: boolean): Access {
  return { id: row.id, name: row.name, role: roleOf(row.role), kind: kindOf(row.kind), email: row.email, domains: domainsOf(row.domains), avatar: row.avatar, enforce };
}

/** The member for a live key, or null. Inactive members and revoked keys do not match. */
export async function memberByKey(db: Db, raw: string): Promise<Access | null> {
  const key = raw.trim();
  if (!key || key.length > 200) return null;
  const [row] = await db.query<Row>(
    `SELECT m.id, m.name, m.email, m.kind, m.role, m.domains, m.avatar
       FROM member_keys k JOIN members m ON m.id = k.member_id
      WHERE k.key_hash = $1 AND k.revoked_at IS NULL AND m.active`,
    [hashKey(key)],
  );
  return row ? asAccess(row, true) : null;
}

/** The signed-in person. No member row yet, and no owner in the backlog: they still have owner powers, so the first owner can be added.
    An allowlisted address with no row, once an owner exists, is not a member. */
export async function accessForEmail(db: Db, email: string, googleName: string): Promise<Access | null> {
  const rows = await db.query<Row>("SELECT id, name, email, kind, role, domains, avatar FROM members WHERE active");
  const owners = rows.filter((r) => r.role === "owner").length;
  const me = rows.find((r) => r.email === email.trim().toLowerCase());
  if (me) return asAccess(me, owners > 0);
  if (owners === 0) return { id: null, name: googleName, role: "owner", kind: "person", email: email.trim().toLowerCase(), domains: [], avatar: null, enforce: false };
  return null;
}

/** The deprecated shared WRITE_KEY: owner powers, and no member to attribute. */
export function legacyAccess(): Access {
  return { id: null, name: "", role: "owner", kind: "person", email: null, domains: [], avatar: null, enforce: false };
}
