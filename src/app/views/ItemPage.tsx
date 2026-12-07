import { useEffect, useState } from "react";
import { CONFIDENCE, FLOW, STAGES, IMPACT_RUBRIC, SCORE_HELP, cap, canMove, hasWork, isScoreStale, isSilent, score, type Item, type ShipLogEntry, type Stage } from "../../shared/domain";
import { kindWord, linkDate, parseWorkLink, stateWord, type WorkLink } from "../../shared/work";
import type { Shared } from "../App";
import { TouchPicker, planMove } from "../forms";
import { ago, fmtDay, fmtNum, fmtScore, isTyping, linkClick, navigate } from "../lib";
import { useRights } from "../access";
import { addLink, logResult, moveItem, patchItem, postCheck, postComment, removeLink, useStore } from "../store";
import { Avatar, Empty, Icon, Inline, StageSelect, Code, Team, TeamTile, Tip, useVocab } from "../ui";
import { ScoreInputs, type Draft } from "../score-inputs";
import { FilesSection, useFilesOn } from "../files";

/* The one forward move of each stage is the page's primary action. Everything else is reached from the stage word. */
const PRIMARY: Partial<Record<Stage, { to: Stage; text: string }>> = {
  triage: { to: "idea", text: "Accept" }, idea: { to: "building", text: "Start building" },
  parked: { to: "building", text: "Resume building" },
  building: { to: "live", text: "Mark live" }, declined: { to: "triage", text: "Reopen request" },
};

export function ItemPage({ id, shared }: { id: string; shared: Shared }) {
  const data = useStore((s) => s.data)!;
  const flash = useStore((s) => s.flash);
  const [logOpen, setLogOpen] = useState(false);
  const item = data.items.find((i) => i.id === id);
  const rights = useRights();
  const now = new Date();
  const editable = item ? rights.can("edit", item) : false;
  const movable = item ? rights.can("move", item) : false;
  const scoreLocked = !editable || (item?.stage === "triage" && !rights.can("triage"));

  const go = (to: Stage) => {
    if (!item || !rights.can("move", item)) return;
    const p = planMove(item, to);
    if (p) shared.requestMove(p); else moveItem(item.id, to);
  };

  const filesOn = useFilesOn();
  const hasFiles = useStore((s) => (s.data?.attachments ?? []).some((a) => a.item_id === item?.id));

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isTyping(e.target) || e.metaKey || e.ctrlKey || e.altKey || document.querySelector(".scrim") || !item) return;
      if (e.key === "Escape") { e.preventDefault(); history.length > 1 ? history.back() : navigate("/"); }
      if ((e.key === "ArrowRight" || e.key === "ArrowLeft") && FLOW.includes(item.stage) && rights.can("move", item)) {
        const to = FLOW[FLOW.indexOf(item.stage) + (e.key === "ArrowRight" ? 1 : -1)];
        if (to) { e.preventDefault(); go(to); }
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  });

  if (!item) return <Empty action={<a className="btn quiet compact" href="/" onClick={linkClick("/")}>Back to the queue</a>}>This item does not exist, or the link is mistyped.</Empty>;

  const log = data.shipLog.filter((l) => l.item_id === item.id);
  const links = data.workLinks.filter((l) => l.item_id === item.id);
  // Building and live items read the problem, the work and the results in one column; once it is live the results come first.
  const showWork = hasWork(item);
  const resultsFirst = item.stage !== "building" && item.stage !== "parked";
  const events = data.events.filter((e) => e.item_id === item.id);
  const silent = isSilent(item, log, now);
  const merged = item.merged_into ? data.items.find((i) => i.id === item.merged_into) : null;
  const moves = movable ? STAGES.filter((s) => canMove(item.stage, s)) : [];
  const primary = movable ? PRIMARY[item.stage] : undefined;
  const hasScore = score(item) != null;
  const showSystem = ["building", "live", "retired"].includes(item.stage) || !!item.system_url;
  const save = (field: string) => (v: string) => patchItem(item.id, { [field]: v === "" ? null : v });
  const back = item.stage === "triage" || item.stage === "declined" ? "/triage" : item.live_at ? "/shipped" : "/";
  const backName = back === "/triage" ? "Triage" : back === "/shipped" ? "Shipped" : "Queue";

  return (
    <>
      <nav className="crumbs" aria-label="Back">
        <a className="btn quiet compact" href={back} onClick={linkClick(back)}><Icon.back />{backName}</a>
      </nav>

      <header className="item-head">
        <div className="team-eyebrow"><TeamTile name={item.team} size="md" />{item.team}<Code id={item.id} /></div>
        <h1><Inline value={item.title} placeholder="Untitled" ariaLabel="title" onSave={save("title")} flash={flash === item.id} locked={!editable} /></h1>
        <div className="move-bar">
          <StageSelect stage={item.stage} silent={silent} moves={moves} onMove={go} />
          <span className="since">since {fmtDay(item.stage_changed_at, now)}</span>
          {primary && <button type="button" className="btn primary compact" onClick={() => go(primary.to)}>{primary.text}</button>}
          {editable && item.stage === "live" && !logOpen && <button type="button" className="btn primary compact" onClick={() => setLogOpen(true)}>Log result</button>}
        </div>
        {item.decision_note && (item.stage === "declined" || item.stage === "retired") && (
          <div className="decision-note">
            <b>{item.stage === "declined" ? (merged ? "Merged" : "Declined") : "Retired"}.</b> {item.decision_note}
            {merged && <> <a className="btn quiet compact" href={`/item/${merged.id}`} onClick={linkClick(`/item/${merged.id}`)}>Open item</a></>}
          </div>
        )}
      </header>

      <div className="item-cols">
        <div style={{ display: "grid", gap: 28, minWidth: 0 }}>
          {showWork ? (<>
            <section className="sect" aria-labelledby="problem">
              <div className="sect-head"><h2 id="problem">Problem</h2></div>
              <Inline kind="textarea" value={item.problem} placeholder="Describe the problem" ariaLabel="problem" onSave={save("problem")} locked={!editable} />
            </section>
            {(item.stage === "building" || item.stage === "parked" || item.stage === "live") && (
              <section className="sect" aria-labelledby="done">
                <div className="sect-head"><h2 id="done">{item.stage === "live" ? "What was done" : item.stage === "parked" ? "Where it stands" : "What is being done"}</h2></div>
                <Inline kind="textarea" value={item.decision_note} placeholder="Say what was built and how it solved the problem" ariaLabel="what was done" onSave={save("decision_note")} locked={!editable} />
              </section>
            )}
            {resultsFirst && <ResultsSection item={item} log={log} now={now} open={logOpen} setOpen={setLogOpen} locked={!editable} />}
            {(item.stage !== "retired" || links.length > 0) && <WorkSection item={item} links={links} now={now} locked={!editable} />}
            {!resultsFirst && <ResultsSection item={item} log={log} now={now} open={logOpen} setOpen={setLogOpen} locked={!editable} />}
            {(filesOn || hasFiles) && <FilesSection itemId={item.id} locked={!editable} />}
          </>) : (<>
            {!(item.stage === "declined" && !hasScore) && <ScoreSection item={item} now={now} locked={scoreLocked} />}
            <Details item={item} now={now} showSystem={showSystem} showProblem save={save} locked={!editable} />
            {(filesOn || hasFiles) && <FilesSection itemId={item.id} locked={!editable} />}
          </>)}
        </div>

        <div style={{ display: "grid", gap: 28, minWidth: 0 }}>
          {showWork && <>
            {!(item.stage === "declined" && !hasScore) && <ScoreSection item={item} now={now} locked={scoreLocked} />}
            <Details item={item} now={now} showSystem={showSystem} showProblem={false} save={save} locked={!editable} />
          </>}
          <section className="sect" aria-labelledby="activity">
            <div className="sect-head"><h2 id="activity">Activity</h2></div>
            <div className="feed">
              {events.map((e) => (
                <div className="feed-row" key={e.id}>
                  <Avatar name={e.actor} size="sm" />
                  <span><b>{e.actor}</b> {describe(e.kind, e.detail)}</span>
                  <span className="t" title={new Date(e.at).toUTCString()}>{fmtDay(e.at, now)}</span>
                </div>
              ))}
            </div>
            {data.meta.space === "real" && <CardNotes item={item} canComment={rights.can("comment")} canCheck={rights.can("log", item)} />}
          </section>
        </div>
      </div>
    </>
  );
}

function Details({ item, now, showSystem, showProblem, save, locked }: { item: Item; now: Date; showSystem: boolean; showProblem: boolean; save: (field: string) => (v: string) => Promise<boolean>; locked: boolean }) {
  const vocab = useVocab();
  const teamOptions = vocab.list.includes(item.team) ? vocab.list : [...vocab.list, item.team];
  return (
    <section className="sect" aria-labelledby="details">
      <div className="sect-head"><h2 id="details">Details</h2></div>
      <dl className="props">
        {showProblem && <div className="prop"><dt>Problem</dt><dd><Inline kind="textarea" value={item.problem} placeholder="Describe the problem" ariaLabel="problem" onSave={save("problem")} locked={locked} /></dd></div>}
        <div className="prop"><dt>{cap(vocab.one)}</dt><dd><Inline kind="select" options={teamOptions} value={item.team} display={<Team name={item.team} />} placeholder={`Choose a ${vocab.one}`} ariaLabel={vocab.one} onSave={save("team")} locked={locked} /></dd></div>
        <div className="prop"><dt>Requested by</dt><dd><Inline value={item.requester} display={<><Avatar name={item.requester} size="sm" />&nbsp; {item.requester}</>} placeholder="Who asked" ariaLabel="requester" onSave={save("requester")} locked={locked} /></dd></div>
        <div className="prop"><dt>Owner</dt><dd><Inline value={item.owner} display={item.owner ? <><Avatar name={item.owner} size="sm" />&nbsp; {item.owner}</> : undefined} placeholder="Unassigned" ariaLabel="owner" onSave={save("owner")} locked={locked} /></dd></div>
        <div className="prop"><dt>Target</dt><dd><Inline kind="date" value={item.target_date} display={item.target_date ? fmtDay(item.target_date, now) : undefined} placeholder="No date" ariaLabel="target date" onSave={save("target_date")} locked={locked} /></dd></div>
        <div className="prop"><dt>Touches</dt><dd><TouchesField item={item} locked={locked} /></dd></div>
        <div className="prop"><dt>Source</dt><dd className="with-open"><div><Inline kind="url" value={item.link} display={item.link ? host(item.link) : undefined} placeholder={`Asked by ${item.requester} in chat, ${fmtDay(item.created_at, now)}`} ariaLabel="source link" onSave={save("link")} locked={locked} /></div>{item.link && <OpenLink href={item.link} what="the source" />}</dd></div>
        {showSystem && <div className="prop"><dt>System</dt><dd className="with-open"><div><Inline kind="url" value={item.system_url} display={item.system_url ? host(item.system_url) : undefined} placeholder="Link it when it ships" ariaLabel="system link" onSave={save("system_url")} locked={locked} /></div>{item.system_url && <OpenLink href={item.system_url} what="the system" />}</dd></div>}
      </dl>
    </section>
  );
}

/** The icon at the end of a row that opens what the row points to. */
function OpenLink({ href, what }: { href: string; what: string }) {
  return <a className="btn icon" href={href} target="_blank" rel="noreferrer" aria-label={`Open ${what}`} title={`Open ${what}`}><Icon.external /></a>;
}

/** Touches are toggles, like on the New request sheet: click the value, pick, Save. */
function TouchesField({ item, locked }: { item: Item; locked: boolean }) {
  const [editing, setEditing] = useState(false);
  const [d, setD] = useState<string[]>(item.touches);
  const [busy, setBusy] = useState(false);
  const save = async () => { setBusy(true); const ok = await patchItem(item.id, { touches: d }); setBusy(false); if (ok) setEditing(false); };
  if (locked) return <span>{item.touches.length ? item.touches.join(", ") : <span className="placeholder">Not set</span>}</span>;
  if (!editing) {
    return (
      <button type="button" className="editable" onClick={() => { setD(item.touches); setEditing(true); }} aria-label="Edit touches">
        {item.touches.length ? item.touches.join(", ") : <span className="placeholder">Not set</span>}
      </button>
    );
  }
  return (
    <div className="edit-stack" onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); setEditing(false); } }}>
      <TouchPicker value={d} onChange={setD} />
      <div className="edit-row">
        <button className="btn primary compact" type="button" onClick={save} disabled={busy}>{busy ? "Saving…" : "Save"}</button>
        <button className="btn quiet compact" type="button" onClick={() => setEditing(false)}>Cancel</button>
      </div>
    </div>
  );
}

const host = (u: string) => { try { const x = new URL(u); return x.host + (x.pathname.length > 1 ? x.pathname : ""); } catch { return u; } };
/* Activity reads as a sentence after the person's name. */
function describe(kind: string, detail: string) {
  const m = detail.match(/^(\w+) → (\w+)$/);
  if (kind === "moved" && m) return `moved it to ${m[2].toLowerCase()}`;
  if (detail === "Accepted into Idea") return "accepted it into the queue";
  return detail[0].toLowerCase() + detail.slice(1);
}

function ScoreSection({ item, now, locked }: { item: Item; now: Date; locked: boolean }) {
  const [editing, setEditing] = useState(false);
  const init = (): Draft => ({ impact: item.impact ?? 3, reach: item.reach ?? 25, confidence: item.confidence ?? 80, effort_days: item.effort_days ?? 3 });
  const [d, setD] = useState(init);
  const [busy, setBusy] = useState(false);
  const [bad, setBad] = useState<string[]>([]);
  useEffect(() => { if (!editing) setD(init()); }, [item, editing]); // eslint-disable-line react-hooks/exhaustive-deps
  const s = score(item);
  const stale = isScoreStale(item, now);
  const save = async () => { setBusy(true); const ok = await patchItem(item.id, { ...d, confirm_score: true }); setBusy(false); if (ok) setEditing(false); };
  const fig = (v: number | null, unit = "") => (v == null ? <span className="nil">–</span> : <>{fmtNum(v)}{unit && <span className="unit">{unit}</span>}</>);

  return (
    <section className="sect" aria-labelledby="score">
      <div className="sect-head">
        <h2 id="score">Score</h2>
        {!locked && !editing && <button className="btn quiet compact" type="button" onClick={() => setEditing(true)}>{s == null ? "Add score" : stale ? "Rescore" : "Edit"}</button>}
      </div>
      <div className="score-card">
        {editing ? (
          <div className="score-edit">
            <ScoreInputs value={d} onChange={setD} onValid={(f, ok) => setBad((b) => (ok ? b.filter((x) => x !== f) : b.includes(f) ? b : [...b, f]))} />
            <div className="panel-actions">
              <span className="hint">New score {fmtScore(score(d)!)}</span>
              <button className="btn quiet compact" type="button" onClick={() => setEditing(false)}>Cancel</button>
              <button className="btn primary compact" type="button" onClick={save} disabled={busy || bad.length > 0}>{busy ? "Saving…" : "Save score"}</button>
            </div>
          </div>
        ) : (<>
          <div className="score-row">
            <div className="meter"><span className="label"><Tip lines={SCORE_HELP.score}>Score</Tip></span><span className="fig" style={stale ? { color: "var(--ink-4)" } : undefined}>{s == null ? <span className="nil">–</span> : fmtScore(s)}</span></div>
            <div className="meter"><span className="label"><Tip lines={SCORE_HELP.impact}>Impact</Tip></span><span className="fig">{fig(item.impact)}</span></div>
            <div className="meter"><span className="label"><Tip lines={SCORE_HELP.reach}>Reach</Tip></span><span className="fig">{fig(item.reach)}</span></div>
            <div className="meter"><span className="label"><Tip lines={SCORE_HELP.confidence}>Confidence</Tip></span><span className="fig">{fig(item.confidence, "%")}</span></div>
            <div className="meter"><span className="label"><Tip lines={SCORE_HELP.effort}>Effort</Tip></span><span className="fig">{fig(item.effort_days, item.effort_days === 1 ? " day" : " days")}</span></div>
          </div>
          {s != null && item.scored_at && (
            <div className="foot">
              Scored {stale ? <b>{ago(item.scored_at, now)}</b> : ago(item.scored_at, now)}{item.scored_by ? ` · ${item.scored_by}` : ""}
            </div>
          )}
        </>)}
      </div>
    </section>
  );
}

function ResultsSection({ item, log, now, open, setOpen, locked }: { item: Item; log: ShipLogEntry[]; now: Date; open: boolean; setOpen: (v: boolean) => void; locked: boolean }) {
  const today = now.toISOString().slice(0, 10);
  const blank = { metric: "", value: "", unit: "", date: today, note: "" };
  const [f, setF] = useState(blank);
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault(); setBusy(true);
    const ok = await logResult(item.id, { ...f, value: f.value === "" ? null : Number(f.value) });
    setBusy(false);
    if (ok) { setF(blank); setOpen(false); }
  };
  return (
    <section className="sect" aria-labelledby="results">
      <div className="sect-head"><h2 id="results">Results</h2>{!locked && item.stage === "building" && !open && <button className="btn quiet compact" type="button" onClick={() => setOpen(true)}>Log result</button>}</div>
      {!locked && open && (
        <form className="log-form" onSubmit={submit}>
          <div className="row4">
            <div className="field"><label htmlFor="lg-date">Measured</label><input id="lg-date" className="input" type="date" max={today} value={f.date} onChange={(e) => setF({ ...f, date: e.target.value })} /></div>
            <div className="field"><label htmlFor="lg-metric">What</label><input id="lg-metric" className="input" autoComplete="off" value={f.metric} onChange={(e) => setF({ ...f, metric: e.target.value })} placeholder="Meetings booked from demo requests" /></div>
            <div className="field"><label htmlFor="lg-value">Value</label><input id="lg-value" className="input mono" type="number" inputMode="decimal" value={f.value} onChange={(e) => setF({ ...f, value: e.target.value })} placeholder="0" /></div>
            <div className="field"><label htmlFor="lg-unit">Unit</label><input id="lg-unit" className="input" autoComplete="off" value={f.unit} onChange={(e) => setF({ ...f, unit: e.target.value })} placeholder="meetings" /></div>
          </div>
          <div className="field"><label htmlFor="lg-note">Note (optional)</label><input id="lg-note" className="input" autoComplete="off" value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} placeholder="How it was measured" /></div>
          <div className="panel-actions">
            <button className="btn quiet compact" type="button" onClick={() => setOpen(false)}>Cancel</button>
            <button className="btn primary compact" type="submit" disabled={busy}>{busy ? "Saving…" : "Log result"}</button>
          </div>
        </form>
      )}
      {log.length === 0 ? (
        !open && <Empty>No results logged.</Empty>
      ) : (
        <div className="log">
          {log.map((l) => (
            <div className="log-row" key={l.id}>
              <span className="d">{fmtDay(l.date, now)}</span>
              <span className="m"><span>{l.metric}</span>{l.note && <span className="note">{l.note}</span>}</span>
              <span className="v">{fmtNum(l.value)}<span className="u">{l.unit === "%" ? "%" : ` ${l.unit}`}</span></span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

/* ------------------------------------------------------------------- work */

const byDateDesc = (a: WorkLink, b: WorkLink) => linkDate(b).localeCompare(linkDate(a)) || b.created_at.localeCompare(a.created_at);

/** The work behind the build as hairline rows: where the code is, the pull requests, the Claude sessions. States are plain words in ink. */
function WorkSection({ item, links, now, locked }: { item: Item; links: WorkLink[]; now: Date; locked: boolean }) {
  const [adding, setAdding] = useState(false);
  const repos = links.filter((l) => l.kind === "repo").sort(byDateDesc);
  const prs = links.filter((l) => l.kind === "pr").sort((a, b) => Number(b.meta.number ?? 0) - Number(a.meta.number ?? 0));
  const sessions = links.filter((l) => l.kind === "session").sort(byDateDesc);
  const commits = links.filter((l) => l.kind === "commit").sort(byDateDesc);
  const other = [...repos.slice(1), ...commits, ...links.filter((l) => l.kind === "doc").sort(byDateDesc)];
  const repo = repos[0];
  const branch = (repo?.meta.branch as string | undefined) ?? (prs.find((p) => p.state === "open" && p.meta.branch)?.meta.branch as string | undefined);
  const strip = repo || branch || commits.length > 0;

  return (
    <section className="sect" aria-labelledby="work">
      <div className="sect-head"><h2 id="work">Work</h2>{!locked && !adding && <button className="btn quiet compact" type="button" onClick={() => setAdding(true)}>Add link</button>}</div>
      {!locked && adding && <AddLink itemId={item.id} onDone={() => setAdding(false)} />}
      {links.length === 0 && !adding ? <Empty>Nothing linked yet.</Empty> : (
        <div className="wk">
          {strip && (
            <div className="wk-strip">
              {repo && <div className="kv"><span>Repo</span><b><a href={repo.url} target="_blank" rel="noreferrer">{String(repo.meta.repo ?? repo.title)}</a></b></div>}
              {branch && <div className="kv"><span>Branch</span><b>{branch}</b></div>}
              {commits[0] && <div className="kv"><span>Last commit</span><b>{fmtDay(linkDate(commits[0]), now)}</b></div>}
            </div>
          )}
          <WorkGroup name="Pull requests" rows={prs} item={item} now={now} locked={locked} />
          <WorkGroup name="Claude sessions" rows={sessions} item={item} now={now} locked={locked} />
          <WorkGroup name="Links" rows={other} item={item} now={now} locked={locked} />
        </div>
      )}
    </section>
  );
}

function WorkGroup({ name, rows, item, now, locked }: { name: string; rows: WorkLink[]; item: Item; now: Date; locked: boolean }) {
  if (!rows.length) return null;
  return (
    <>
      <div className="wk-head">{name}<span className="n">{rows.length}</span></div>
      {rows.map((l) => (
        <div className="wk-row" key={l.id}>
          <span className="no">
            {l.kind === "pr" ? (l.meta.number ? `#${l.meta.number}` : "PR") : l.kind === "session" ? <Avatar name={l.created_by} size="sm" /> : l.kind === "repo" ? "Repo" : l.kind === "commit" ? "Commit" : "Link"}
          </span>
          <a className="t" href={l.url} target="_blank" rel="noreferrer">{l.title}</a>
          <span className={`st${l.state === "open" && l.meta.draft !== true ? " open" : l.meta.draft === true ? " draft" : ""}`}>{stateWord(l)}</span>
          <span className="d">{fmtDay(linkDate(l), now)}</span>
          {!locked && <button className="btn icon wk-x" type="button" aria-label={`Remove ${l.title}`} onClick={() => removeLink(item.id, l)}><Icon.close /></button>}
        </div>
      ))}
    </>
  );
}

/** One field: paste an address. A pull request, repository, commit or Claude session is recognised; a session or plain link can be named. */
function AddLink({ itemId, onDone }: { itemId: string; onDone: () => void }) {
  const [url, setUrl] = useState("");
  const [title, setTitle] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const seen = url.trim() ? parseWorkLink(url) : null;
  const known = seen && !("error" in seen) ? seen : null;
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!url.trim()) return;
    setBusy(true); setErr(null);
    const bad = await addLink(itemId, { url: url.trim(), title: title.trim() || undefined });
    setBusy(false);
    if (bad) setErr(bad); else onDone();
  };
  return (
    <form className="wk-add" onSubmit={submit} onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); onDone(); } }} noValidate>
      <div className="edit-row">
        <input className="input" aria-label="Link to add" type="url" autoFocus autoComplete="off" spellCheck={false} placeholder="Paste a GitHub or Claude session link" value={url} onChange={(e) => { setUrl(e.target.value); setErr(null); }} />
        <button className="btn quiet compact" type="submit" disabled={busy || !url.trim()}>{busy ? "Adding…" : "Add"}</button>
        <button className="btn text compact" type="button" onClick={onDone}>Cancel</button>
      </div>
      {known && <span className="hint">{known.kind === "pr" || known.kind === "repo" || known.kind === "commit" ? `${kindWord(known.kind)[0].toUpperCase()}${kindWord(known.kind).slice(1)}, ${known.title}` : `${kindWord(known.kind)[0].toUpperCase()}${kindWord(known.kind).slice(1)}`}</span>}
      {known && (known.kind === "session" || known.kind === "doc") && <input className="input" aria-label="Name for this link" autoComplete="off" placeholder="Name it (optional)" value={title} onChange={(e) => setTitle(e.target.value)} />}
      {err && <span className="error-text" role="alert">{err}</span>}
    </form>
  );
}

/** A comment on any card, and a check on a card this member owns. The demo does not show either. */
function CardNotes({ item, canComment, canCheck }: { item: Item; canComment: boolean; canCheck: boolean }) {
  const [text, setText] = useState("");
  const [name, setName] = useState("");
  const [verdict, setVerdict] = useState("pass");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  if (!canComment && !canCheck) return null;
  const comment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!text.trim()) return;
    setBusy(true); setErr(null);
    try { await postComment(item.id, text.trim()); setText(""); } catch (ex) { setErr((ex as Error).message); }
    setBusy(false);
  };
  const check = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    setBusy(true); setErr(null);
    try { await postCheck(item.id, { name: name.trim(), verdict }); setName(""); } catch (ex) { setErr((ex as Error).message); }
    setBusy(false);
  };
  return (
    <>
      {canComment && (
        <form className="edit-row" onSubmit={comment}>
          <input className="input" aria-label="Comment" placeholder="Comment" value={text} maxLength={2000} onChange={(e) => setText(e.target.value)} />
          <button className="btn compact" type="submit" disabled={busy || !text.trim()}>Comment</button>
        </form>
      )}
      {canCheck && (
        <form className="edit-row" onSubmit={check}>
          <input className="input" aria-label="Check" placeholder="Check" value={name} maxLength={31} onChange={(e) => setName(e.target.value)} />
          <select className="select" aria-label="Verdict" value={verdict} onChange={(e) => setVerdict(e.target.value)}>
            <option value="pass">pass</option>
            <option value="fail">fail</option>
          </select>
          <button className="btn compact" type="submit" disabled={busy || !name.trim()}>Record</button>
        </form>
      )}
      {err && <span className="error-text" role="alert">{err}</span>}
    </>
  );
}
