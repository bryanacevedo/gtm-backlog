import { useMemo } from "react";
import type { Item } from "../../shared/domain";
import { fmtDay, fmtMonth, linkClick, plural } from "../lib";
import { useRights } from "../access";
import { moveItem, useStore } from "../store";
import { Avatar, Code, Empty, StageLabel, Team } from "../ui";

/* Declined and retired requests live here, out of the working views. Nothing is deleted:
   Restore sends a declined request back to Idea and a retired one back to Live. */
export function Archive() {
  const data = useStore((s) => s.data)!;
  const now = new Date();

  const months = useMemo(() => {
    const gone = data.items
      .filter((i) => i.stage === "declined" || i.stage === "retired")
      .sort((a, b) => b.stage_changed_at.localeCompare(a.stage_changed_at));
    const groups = new Map<string, Item[]>();
    for (const i of gone) {
      const k = i.stage_changed_at.slice(0, 7);
      groups.set(k, [...(groups.get(k) ?? []), i]);
    }
    return [...groups.entries()];
  }, [data]);

  const total = months.reduce((n, [, i]) => n + i.length, 0);

  return (
    <>
      <header className="page-head">
        <h1>Archive</h1>
        <span className="count">{total}</span>
      </header>
      <p className="archive-lede">Dropped and retired requests, kept with the reason. Restore one to bring it back.</p>
      {months.length === 0 ? (
        <Empty>Nothing archived. Declined and retired requests land here.</Empty>
      ) : months.map(([key, items]) => (
        <section className="month" key={key} aria-labelledby={`a-${key}`}>
          <div className="month-head"><h2 id={`a-${key}`}>{fmtMonth(key + "-01")}</h2><span className="n">{plural(items.length, "request")}</span></div>
          {items.map((item) => <ArchiveRow key={item.id} item={item} now={now} />)}
        </section>
      ))}
    </>
  );
}

function ArchiveRow({ item, now }: { item: Item; now: Date }) {
  const canRestore = useRights().can("move", item);
  const href = `/item/${item.id}`;
  const merged = !!item.merged_into;
  const target = item.stage === "retired" ? "live" : "idea";
  const verb = item.stage === "retired" ? "Retired" : merged ? "Merged" : "Declined";
  return (
    <div className="archive-row">
      <div className="what">
        <a className="t" href={href} onClick={linkClick(href)}>{item.title}</a>
        <span className="by"><Code id={item.id} /><Avatar name={item.owner} size="sm" /> {item.owner ?? "GTM team"} for <Team name={item.team} /></span>
      </div>
      <div className="why">
        <span className="st"><StageLabel stage={item.stage} /></span>
        <span className="note">{item.decision_note ?? "No reason was written."}</span>
      </div>
      <div className="when">
        <span>{verb} {fmtDay(item.stage_changed_at, now)}</span>
        {merged
          ? <a className="btn quiet" href={`/item/${item.merged_into}`} onClick={linkClick(`/item/${item.merged_into}`)}>Open the original</a>
          : canRestore && <button className="btn" type="button" onClick={() => moveItem(item.id, target)} aria-label={`Restore ${item.title} to ${target === "live" ? "Live" : "Idea"}`}>Restore</button>}
      </div>
    </div>
  );
}
