/* Who may do what in the real backlog. Pure: the API refuses with these words, and the app hides the same actions.
   The demo never calls this. A card is owned when it is assigned to the member or sits in a domain they own. */

import type { Stage } from "./domain.ts";

export const ROLES = ["owner", "member"] as const;
export type Role = (typeof ROLES)[number];
export const MEMBER_KINDS = ["person", "agent"] as const;
export type MemberKind = (typeof MEMBER_KINDS)[number];

/** The caller, once the real space knows who they are. `enforce` is false for the deprecated shared key and before the first owner exists. */
export interface Access {
  id: string | null;
  name: string;
  role: Role;
  kind: MemberKind;
  email: string | null;
  domains: string[];
  avatar: string | null;
  enforce: boolean;
}

/** What /api/state tells the screen. No key material. */
export interface AccessView {
  enforce: boolean;
  role: Role | null;
  member: { id: string; name: string; kind: MemberKind; email: string | null; domains: string[]; avatar: string | null } | null;
}

export type Act = "create" | "comment" | "triage" | "move" | "edit" | "log" | "link" | "attach" | "settings" | "members";

const CARD_ACTS: Act[] = ["move", "edit", "log", "link", "attach"];

export const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Assigned to this member, or standing in a domain they own. The card is read as it is now, so a member cannot claim it by editing it first. */
export function ownsCard(who: { name: string; domains: string[] }, item: { owner: string | null; team: string }): boolean {
  if (item.owner && sameName(item.owner, who.name)) return true;
  return who.domains.includes(item.team);
}

const TRIAGE = "Only the owner accepts, merges or declines a request.";
const TRIAGE_FIELDS = "Only the owner sets the score or the decision while a request is in Triage.";
const NOT_YOURS = "That card belongs to someone else.";
const SETTINGS = "Only the owner changes settings.";
const MEMBERS = "Only the owner changes members.";
const DECISION_FIELDS = new Set(["impact", "reach", "confidence", "effort_days", "decision_note"]);

/** Null when the action is allowed, otherwise the sentence to show. Owners, and callers who are not under enforcement, are allowed.
    An agent never manages members, even if a row was marked owner: a key must not be able to mint keys. */
export function canAct(access: Access, act: Act, item?: { owner: string | null; team: string; stage?: Stage }): string | null {
  if (!access.enforce) return null;
  if (access.kind === "agent" && act === "members") return MEMBERS;
  if (access.role === "owner") return null;
  if (act === "create" || act === "comment") return null;
  if (act === "settings") return SETTINGS;
  if (act === "members") return MEMBERS;
  if (act === "triage") return TRIAGE;
  if (CARD_ACTS.includes(act)) {
    if (!item || !ownsCard(access, item)) return NOT_YOURS;
    // Leaving Triage is the owner's decision, even on a card this member owns.
    if (act === "move" && item.stage === "triage") return TRIAGE;
    return null;
  }
  return SETTINGS;
}

/** A member may correct a request that is still in Triage. The score and the decision note are the owner's decision, so those fields are refused. */
export function triageFieldError(access: Access, item: { stage?: Stage }, fields: readonly string[]): string | null {
  if (!access.enforce || access.role === "owner") return null;
  if (item.stage !== "triage") return null;
  return fields.some((f) => DECISION_FIELDS.has(f)) ? TRIAGE_FIELDS : null;
}

export function accessView(access: Access | null): AccessView {
  if (!access) return { enforce: true, role: null, member: null };
  return {
    enforce: access.enforce,
    role: access.role,
    member: access.id
      ? { id: access.id, name: access.name, kind: access.kind, email: access.email, domains: access.domains, avatar: access.avatar }
      : null,
  };
}
