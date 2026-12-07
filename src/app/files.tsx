/* Attachments: the picker on the new-request form and the Files block on a card. Real space only (the demo stores no files). */

import { useRef, useState } from "react";
import { ACCEPT, ALLOWED_WORDS, MAX_FILES_PER_CARD, MAX_FILE_BYTES, isInline, prettySize, type Attachment } from "../shared/attachments";
import { refreshAfterUploads, removeFile, uploadFile, useStore } from "./store";
import { Icon } from "./ui";

/** True when this install can hold files for the person looking: the real space, with a file store behind it. */
export const useFilesOn = () => useStore((s) => !!s.data && !s.data.meta.demo && !!s.data.meta.attachmentsOn);

/** An early, plain check so a wrong pick says so at once. The server decides again. */
export function checkPick(have: number, file: File): string | null {
  if (have >= MAX_FILES_PER_CARD) return `A card holds at most ${MAX_FILES_PER_CARD} files.`;
  if (file.size > MAX_FILE_BYTES) return `${file.name} is over ${MAX_FILE_BYTES / 1024 / 1024} MB.`;
  if (file.size === 0) return `${file.name} is empty.`;
  return null;
}

const ext = (n: string) => (n.includes(".") ? n.split(".").pop()!.slice(0, 4).toUpperCase() : "FILE");

function Thumb({ file }: { file: Attachment }) {
  return isInline(file.content_type)
    ? <img className="att-thumb" src={`/api/attachments/${file.id}`} alt="" loading="lazy" width={40} height={40} />
    : <span className="att-thumb att-ext" aria-hidden="true">{ext(file.name)}</span>;
}

/** The chooser inside the New request form: what is picked so far, each removable before it is sent. */
export function FilePicker({ files, setFiles, problem }: { files: File[]; setFiles: (f: File[]) => void; problem: string | null }) {
  const [note, setNote] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const add = (list: FileList | null) => {
    const next = [...files]; let msg: string | null = null;
    for (const f of Array.from(list ?? [])) { const e = checkPick(next.length, f); if (e) msg = e; else next.push(f); }
    setFiles(next); setNote(msg);
    if (input.current) input.current.value = "";
  };
  return (
    <div className="field">
      <label htmlFor="nr-files">Attachments (optional)</label>
      <div className="att-pick">
        <label className="btn quiet compact" htmlFor="nr-files">Add files</label>
        <input id="nr-files" ref={input} className="sr-only" type="file" multiple accept={ACCEPT} onChange={(e) => add(e.target.files)} />
        <span className="att-hint">Up to {MAX_FILES_PER_CARD}, {MAX_FILE_BYTES / 1024 / 1024} MB each: {ALLOWED_WORDS}.</span>
      </div>
      {files.length > 0 && (
        <ul className="att-list" aria-label="Files to attach">
          {files.map((f, i) => (
            <li className="att-row" key={`${f.name}-${i}`}>
              <span className="att-thumb att-ext" aria-hidden="true">{ext(f.name)}</span>
              <span className="att-name"><span className="t">{f.name}</span><span className="d">{prettySize(f.size)}</span></span>
              <button className="btn icon att-x" type="button" aria-label={`Remove ${f.name}`} onClick={() => setFiles(files.filter((_, j) => j !== i))}><Icon.close /></button>
            </li>
          ))}
        </ul>
      )}
      {(note || problem) && <p className="error-text" role="alert" style={{ margin: 0 }}>{note ?? problem}</p>}
    </div>
  );
}

/** The Files block on a card: thumbnails for images, download links for the rest, add and remove. */
export function FilesSection({ itemId, locked = false }: { itemId: string; locked?: boolean }) {
  const all = useStore((s) => s.data?.attachments);
  const files = (all ?? []).filter((a) => a.item_id === itemId);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const add = async (list: FileList | null) => {
    setBusy(true); setErr(null);
    let have = files.length; const bad: string[] = [];
    for (const f of Array.from(list ?? [])) {
      const e = checkPick(have, f) ?? (await uploadFile(itemId, f));
      if (e) bad.push(e); else have++;
    }
    refreshAfterUploads();
    if (bad.length) setErr(bad.join(" "));
    setBusy(false);
    if (input.current) input.current.value = "";
  };
  return (
    <section className="sect" aria-labelledby="files">
      <div className="sect-head"><h2 id="files">Files</h2>
        {!locked && files.length < MAX_FILES_PER_CARD && <>
          <label className={`btn quiet compact${busy ? " disabled" : ""}`} htmlFor="files-add">{busy ? "Adding…" : "Add files"}</label>
          <input id="files-add" ref={input} className="sr-only" type="file" multiple accept={ACCEPT} disabled={busy} onChange={(e) => void add(e.target.files)} />
        </>}
      </div>
      {err && <p className="error-text" role="alert" style={{ margin: 0 }}>{err}</p>}
      {files.length === 0 ? <p className="att-empty">No files yet.</p> : (
        <ul className="att-list" aria-label="Files">
          {files.map((f) => (
            <li className="att-row" key={f.id}>
              <Thumb file={f} />
              <span className="att-name">
                <a className="t" href={`/api/attachments/${f.id}`} target="_blank" rel="noreferrer">{f.name}</a>
                <span className="d">{prettySize(f.size)}</span>
              </span>
              {!locked && <button className="btn icon att-x" type="button" aria-label={`Remove ${f.name}`} onClick={() => { if (window.confirm(`Delete ${f.name}? The file is removed for good.`)) void removeFile(f); }}><Icon.close /></button>}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
