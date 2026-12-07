/* Members, in Settings. An owner adds people and agents, sets what they own, and makes a key the agent sees once.
   A member sees their own profile and nothing they could use to change someone else. */

import { useEffect, useState } from "react";
import { useRights } from "./access";
import { createMember, fetchMembers, mintKey, patchMember, revokeKey, type MemberRow } from "./store";
import { Avatar, useVocab } from "./ui";

export function YourProfile() {
  const access = useRights().access;
  const name = access?.member?.name;
  if (!name) return null;
  const domains = access.member?.domains ?? [];
  return (
    <section className="set-block" aria-labelledby="set-profile">
      <h3 id="set-profile">Your profile</h3>
      <div className="photo-row">
        <Avatar name={name} size="lg" agent={access.member?.kind === "agent"} />
        <span>{name}</span>
        <span className="list-n">{access?.role === "owner" ? "Owner" : "Member"}</span>
        <span className="list-n">{domains.length ? domains.join(", ") : "No domain"}</span>
      </div>
    </section>
  );
}

export function MembersPanel() {
  const domains = useVocab().list;
  const [rows, setRows] = useState<MemberRow[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [secret, setSecret] = useState<{ name: string; key: string } | null>(null);
  const [draft, setDraft] = useState({ name: "", kind: "agent" as "person" | "agent", role: "member" as "owner" | "member", email: "", domains: [] as string[] });

  const reload = () => fetchMembers().then(setRows).catch((e) => setErr((e as Error).message));
  useEffect(() => { void reload(); }, []);

  const run = async (f: () => Promise<void>) => {
    setBusy(true); setErr(null);
    try { await f(); await reload(); } catch (e) { setErr((e as Error).message); }
    setBusy(false);
  };
  const add = () => run(async () => {
    await createMember({ name: draft.name.trim(), kind: draft.kind, role: draft.role, email: draft.kind === "person" ? draft.email.trim() : undefined, domains: draft.domains });
    setDraft({ name: "", kind: "agent", role: "member", email: "", domains: [] });
  });
  const toggleDomain = (id: string, have: string[], domain: string) => {
    const next = have.includes(domain) ? have.filter((d) => d !== domain) : [...have, domain];
    void run(() => patchMember(id, { domains: next }).then(() => undefined));
  };

  return (
    <section className="set-block" aria-labelledby="set-members">
      <h3 id="set-members">Members</h3>
      <div className="mem-rows">
        {(rows ?? []).map((m) => (
          <div key={m.id} className="mem">
            <div className="mem-row">
              <Avatar name={m.name} agent={m.kind === "agent"} />
              <span className="list-name">{m.name}{!m.active && <span className="list-n"> Inactive</span>}</span>
              <span className="list-n">{m.kind === "agent" ? "Agent" : "Person"}</span>
              <select className="select mem-role" aria-label={`Role of ${m.name}`} value={m.role} disabled={busy} onChange={(e) => void run(() => patchMember(m.id, { role: e.target.value }).then(() => undefined))}>
                <option value="owner" disabled={m.kind === "agent"}>Owner</option>
                <option value="member">Member</option>
              </select>
              <div className="mem-acts">
              <button type="button" className="btn quiet compact" aria-expanded={open === m.id} onClick={() => setOpen(open === m.id ? null : m.id)}>Domains</button>
              {m.kind === "agent" && <span className="mono">{m.key?.prefix ?? "No key"}</span>}
              {m.kind === "agent" && <button type="button" className="btn quiet compact" disabled={busy} onClick={() => void run(async () => { const made = await mintKey(m.id); setSecret({ name: m.name, key: made.key }); })}>New key</button>}
              {m.kind === "agent" && m.key && <button type="button" className="btn quiet compact" disabled={busy} onClick={() => { if (window.confirm(`Revoke ${m.name}'s key?`)) void run(() => revokeKey(m.id)); }}>Revoke</button>}
              <button type="button" className="btn quiet compact" disabled={busy} onClick={() => { if (window.confirm(m.active ? `Deactivate ${m.name}?` : `Restore ${m.name}?`)) void run(() => patchMember(m.id, { active: !m.active }).then(() => undefined)); }}>{m.active ? "Deactivate" : "Restore"}</button>
              </div>
            </div>
            {open === m.id && (
              <div className="checks" role="group" aria-label={`Domains ${m.name} owns`}>
                {domains.map((d) => (
                  <label key={d} className="check">
                    <input type="checkbox" checked={m.domains.includes(d)} onChange={() => toggleDomain(m.id, m.domains, d)} />{d}
                  </label>
                ))}
              </div>
            )}
          </div>
        ))}
      </div>
      {secret && (
        <div className="edit-row">
          <input className="input mono" readOnly aria-label={`Key for ${secret.name}`} value={secret.key} />
          <button type="button" className="btn compact" onClick={() => void navigator.clipboard?.writeText(secret.key)}>Copy</button>
          <button type="button" className="btn quiet compact" onClick={() => setSecret(null)}>Hide</button>
        </div>
      )}
      <div className="mem-add">
        <input className="input" aria-label="New member" placeholder="Name" value={draft.name} maxLength={60} autoComplete="off" onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
        <select className="select" aria-label="Kind" value={draft.kind} onChange={(e) => { const kind = e.target.value as "person" | "agent"; setDraft({ ...draft, kind, role: kind === "agent" ? "member" : draft.role }); }}>
          <option value="agent">Agent</option>
          <option value="person">Person</option>
        </select>
        <select className="select" aria-label="Role" value={draft.role} onChange={(e) => setDraft({ ...draft, role: e.target.value as "owner" | "member" })}>
          <option value="member">Member</option>
          <option value="owner" disabled={draft.kind === "agent"}>Owner</option>
        </select>
        {draft.kind === "person" && <input className="input" aria-label="Google address" placeholder="name@example.com" value={draft.email} autoComplete="off" onChange={(e) => setDraft({ ...draft, email: e.target.value })} />}
        <button type="button" className="btn compact" disabled={busy || !draft.name.trim()} onClick={() => void add()}>Add member</button>
      </div>
      {draft.name.trim() && (
        <div className="checks" role="group" aria-label="Domains for the new member">
          {domains.map((d) => (
            <label key={d} className="check">
              <input type="checkbox" checked={draft.domains.includes(d)} onChange={() => setDraft({ ...draft, domains: draft.domains.includes(d) ? draft.domains.filter((x) => x !== d) : [...draft.domains, d] })} />{d}
            </label>
          ))}
        </div>
      )}
      <span className="error-text" role={err ? "alert" : undefined}>{err}</span>
    </section>
  );
}
