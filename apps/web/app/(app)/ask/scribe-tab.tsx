"use client";
import {
  CHECKED_LABEL,
  clock,
  consentFor,
  highlight,
  type NoteTemplate,
  templateById,
  warningFor,
} from "@inferazo/scribe/templates";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { cancelUpload, chunkedUpload, type UploadError } from "@/lib/chunked-upload";
import { api, fmtDate } from "@/lib/client";
import { askConfirm } from "@/lib/in-page-dialog";
import { useMode, WhereItRuns } from "@/lib/mode-context";
import { modelLabel } from "@/lib/privacy";
import { lengthText, progressText, SCRIBE_ACCEPT, SCRIBE_LIMITS, SCRIBE_MAX_BYTES } from "@/lib/scribe-ui";

interface Section {
  title: string;
  body: string;
}
interface Segment {
  start: number;
  end: number;
  text: string;
}
interface Choices {
  templates: NoteTemplate[];
  custom: { id: string; name: string; instructions: string }[];
  last: string;
  canManage: boolean;
}
interface Note {
  id: string;
  title: string;
  source: "record" | "upload";
  status: "transcribing" | "drafting" | "review" | "approved" | "failed";
  error: string | null;
  progress: number | null;
  durationS: number | null;
  transcript: string | null;
  sttModel: string | null;
  template: string;
  sections: Section[] | null;
  segments: Segment[] | null;
  checkedAt: string | null;
  noteModel: string | null;
  flags: string[];
  approvedBy: string | null;
  approvedAt: string | null;
  audioDeleteAt: string | null;
  hasAudio: boolean;
  createdAt: string;
}

/** The picked template is remembered per browser too, so it sticks before this person's first note. */
const TEMPLATE_KEY = "scribe.template";
/** Copies text, with a fallback for browsers without the async clipboard (or on plain http). */
async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  }
}

function statusText(n: Note) {
  if (n.status === "approved") return <span className="ok">Approved by {n.approvedBy}</span>;
  if (n.status === "review") return <span className="am">Waiting for approval</span>;
  if (n.status === "failed") return <span className="rd">Failed: {n.error}</span>;
  return <span className="note">{progressText(n.status, n.progress)}</span>;
}

/** A file on its way up: name, bytes sent, and how to stop it. */
interface Sending {
  name: string;
  sent: number;
  total: number;
  ctrl: AbortController;
  id?: string;
}
const pct = (u: Sending) => (u.total ? Math.floor((u.sent / u.total) * 100) : 0);

/** Scribe tab of Ask (it used to be its own page, /scribe, which now redirects here). */
export function ScribeTab() {
  const [notes, setNotes] = useState<Note[]>([]);
  const [sel, setSel] = useState<string | null>(null);
  const [edit, setEdit] = useState<string[] | null>(null);
  const [consent, setConsent] = useState(false);
  const [checked, setChecked] = useState(false);
  const [choices, setChoices] = useState<Choices | null>(null);
  const [template, setTemplate] = useState<string>("");
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [sending, setSending] = useState<Sending | null>(null);
  const busy = !!sending;
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");
  const { mode } = useMode();
  const sendingRef = useRef<Sending | null>(null);
  // Leaving the page stops sending; the session stays, so picking the same file again resumes it.
  useEffect(() => {
    return () => sendingRef.current?.ctrl.abort();
  }, []);

  const load = useCallback(async () => {
    const r = await api("/api/scribe");
    setNotes(r.notes);
    setSel((cur) => cur ?? r.notes.find((n: Note) => n.status === "review")?.id ?? r.notes[0]?.id ?? null);
  }, []);
  const loadChoices = useCallback(async () => {
    const c = await api<Choices>("/api/scribe/templates");
    if (!Array.isArray(c?.templates)) return;
    setChoices(c);
    setTemplate((cur) => {
      const saved = cur || (typeof localStorage !== "undefined" ? localStorage.getItem(TEMPLATE_KEY) : null) || "";
      // This browser's last pick, else the template of the person's latest note (so it follows them across devices).
      return c.templates.some((t) => t.id === saved) ? saved : c.last;
    });
  }, []);
  useEffect(() => {
    loadChoices().catch(() => {});
  }, [loadChoices]);
  const pickTemplate = (id: string) => {
    setTemplate(id);
    setConsent(false);
    try {
      localStorage.setItem(TEMPLATE_KEY, id);
    } catch {}
  };
  const tpl = choices?.templates.find((t) => t.id === template) ?? templateById(template || "meeting");
  useEffect(() => {
    load().catch((e) => setErr(e.message));
    const t = setInterval(() => load().catch(() => {}), 4_000);
    return () => clearInterval(t);
  }, [load]);

  const n = notes.find((x) => x.id === sel);
  const nt = n ? (choices?.templates.find((t) => t.id === n.template) ?? templateById(n.template)) : tpl;
  // biome-ignore lint/correctness/useExhaustiveDependencies: a different note starts unchecked.
  useEffect(() => {
    setChecked(false);
  }, [sel]);

  async function act(fn: () => Promise<unknown>, ok?: string) {
    setErr("");
    setMsg("");
    try {
      await fn();
      if (ok) setMsg(ok);
      await load();
    } catch (x) {
      setErr((x as Error).message);
    }
  }

  /**
   * Any size up to 500 MB, audio or video, in 8 MB parts (the proxy refuses single requests over 50 MB), with a
   * progress bar and Cancel. Every failure ends with a message and the button back; it never says "Uploading" forever.
   */
  async function upload(e: React.ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0];
    e.target.value = "";
    if (!f) return;
    setErr("");
    setMsg("");
    if (f.size > SCRIBE_MAX_BYTES) {
      setErr(SCRIBE_LIMITS);
      return;
    }
    const s: Sending = { name: f.name, sent: 0, total: f.size, ctrl: new AbortController() };
    sendingRef.current = s;
    setSending(s);
    try {
      const r = await chunkedUpload<{ note: Note }>({
        kind: "scribe",
        file: f,
        meta: { consent: "yes", source: "upload", template: tpl.id, title: f.name.replace(/\.[^.]+$/, "") },
        signal: s.ctrl.signal,
        onSession: (id) => {
          s.id = id;
        },
        onProgress: (sent, total) => setSending((cur) => (cur === null ? cur : { ...cur, sent, total })),
      });
      setSel(r.note.id);
      setMsg("Uploaded. You can leave this page: the note is written in the background and shows here when ready.");
      await load().catch(() => {});
    } catch (x) {
      const ue = x as UploadError;
      if (ue.code === "cancelled") {
        if (s.id) await cancelUpload(s.id);
        setMsg("Upload cancelled.");
      } else {
        setErr(ue.message || "The upload failed. Try again.");
      }
    } finally {
      sendingRef.current = null;
      setSending(null);
    }
  }

  const saveEdit = () =>
    act(async () => {
      if (!n || !edit) return;
      await api(`/api/scribe/${n.id}`, { method: "PATCH", json: { sections: edit } });
      setEdit(null);
    }, "Saved.");
  const approve = () =>
    act(async () => {
      if (!n) return;
      if (!checked) throw new Error(`Tick "${CHECKED_LABEL}" first.`);
      if (edit) await api(`/api/scribe/${n.id}`, { method: "PATCH", json: { sections: edit } });
      setEdit(null);
      await api(`/api/scribe/${n.id}/approve`, { method: "POST", json: { checked: true } });
      setChecked(false);
    }, "Approved. Copy the note or export it.");
  async function copyNote() {
    if (!n) return;
    setErr("");
    setMsg("");
    try {
      const res = await fetch(`/api/scribe/${n.id}/export?format=txt`);
      if (!res.ok) throw new Error("The note could not be fetched");
      if (await copyText(await res.text())) setMsg("Note copied.");
      else setErr("Your browser blocked copying. Use Export text instead.");
    } catch (x) {
      setErr((x as Error).message);
    }
  }
  const retry = () => act(() => api(`/api/scribe/${n!.id}`, { method: "PATCH", json: { retry: true } }));
  const dropAudio = async () => {
    if (
      !(await askConfirm({
        message: "Delete the recording now? The note and transcript stay.",
        confirmLabel: "Delete",
        danger: true,
      }))
    )
      return;
    await act(() => api(`/api/scribe/${n!.id}/audio`, { method: "DELETE" }), "Recording deleted.");
  };
  const remove = async () => {
    if (
      !(await askConfirm({
        message: "Delete this note, its transcript and its recording?",
        confirmLabel: "Delete",
        danger: true,
      }))
    )
      return;
    await act(async () => {
      await api(`/api/scribe/${n!.id}`, { method: "DELETE" });
      setSel(null);
    });
  };

  return (
    <>
      <h2>Scribe</h2>
      <p className="note">
        Record or upload a meeting, call or consultation; get a transcript and notes. The recording is deleted after 7
        days. Only you see your notes.
      </p>
      <WhereItRuns work="scribe" />
      {err && <p className="err">{err}</p>}
      {msg && <p className="ok">{msg}</p>}
      <table>
        <thead>
          <tr>
            <th>Recording</th>
            <th>Recorded</th>
            <th>Length</th>
            <th>Note</th>
          </tr>
        </thead>
        <tbody>
          {sending && (
            <tr>
              <td>
                <b>{sending.name.replace(/\.[^.]+$/, "")}</b>
              </td>
              <td>
                <span className="note">Uploading</span>
              </td>
              <td>—</td>
              <td>
                <span className="note">Uploading {pct(sending)}%</span>
              </td>
            </tr>
          )}
          {notes.map((x) => (
            <tr
              key={x.id}
              style={{ cursor: "pointer", background: x.id === sel ? "var(--p2)" : undefined }}
              onClick={() => {
                setSel(x.id);
                setEdit(null);
              }}
            >
              <td>
                <b>{x.title}</b>
              </td>
              <td>
                {fmtDate(x.createdAt)}
                <br />
                <span className="note">{x.source === "record" ? "Recorded in the browser" : "Uploaded file"}</span>
              </td>
              <td>{lengthText(x.durationS)}</td>
              <td>{statusText(x)}</td>
            </tr>
          ))}
          {!notes.length && !sending && (
            <tr>
              <td colSpan={4} className="note">
                No recordings yet.
              </td>
            </tr>
          )}
        </tbody>
      </table>
      <div className="card" style={{ marginTop: 12 }}>
        <label htmlFor="scribe-template" style={{ margin: "0 0 4px" }}>
          Note template
        </label>
        <select
          id="scribe-template"
          name="template"
          value={tpl.id}
          onChange={(e) => pickTemplate(e.target.value)}
          style={{ maxWidth: 420 }}
        >
          {(choices?.templates ?? [tpl]).map((t) => (
            <option key={t.id} value={t.id}>
              {t.name}
            </option>
          ))}
        </select>
        <p className="note" style={{ margin: "4px 0 12px" }}>
          {tpl.hint}
        </p>
        <label htmlFor="scribe-consent" className="row" style={{ margin: 0 }}>
          <input
            id="scribe-consent"
            name="consent"
            type="checkbox"
            style={{ width: "auto", minHeight: 0 }}
            checked={consent}
            onChange={(e) => setConsent(e.target.checked)}
          />
          <b>{consentFor(tpl)}</b>
        </label>
        <p className="note" style={{ margin: "6px 0 10px" }}>
          {consent ? "Recording and upload are on." : "Tick this first: recording and upload stay off until you do."}
        </p>
        <div className="row">
          {consent ? (
            <Link className="btn" href={`/scribe/record?consent=1&template=${encodeURIComponent(tpl.id)}`}>
              Record
            </Link>
          ) : (
            <button type="button" className="btn" disabled>
              Record
            </button>
          )}
          <Link className="btn g" href="/ask/scribe/meetings">
            Meeting bot
          </Link>
          {sending ? (
            <button type="button" className="btn g" onClick={() => sending.ctrl.abort()}>
              Cancel upload
            </button>
          ) : (
            <label
              htmlFor="scribe-upload"
              className="btn g"
              aria-disabled={!consent}
              style={{
                margin: 0,
                opacity: consent ? 1 : 0.5,
                cursor: consent ? "pointer" : "not-allowed",
              }}
            >
              Upload audio or video
            </label>
          )}
          <input
            id="scribe-upload"
            name="audio"
            type="file"
            hidden
            disabled={!consent || busy}
            accept={SCRIBE_ACCEPT}
            onChange={upload}
          />
        </div>
        {sending && (
          <div style={{ marginTop: 10 }} role="status">
            <progress
              max={100}
              value={pct(sending)}
              aria-label={`Uploading ${sending.name}`}
              style={{ width: "100%" }}
            />
            <span className="note">
              Uploading {sending.name}: {pct(sending)}% of {(sending.total / 1048576).toFixed(0)} MB
            </span>
          </div>
        )}
        <p className="note" style={{ margin: "6px 0 0" }}>
          {SCRIBE_LIMITS}. Videos are fine: only their sound is kept.
        </p>
      </div>
      {choices?.canManage && <CustomTemplates choices={choices} reload={loadChoices} />}

      {n && (
        <div className="card" style={{ marginTop: 20 }}>
          <h3>
            {n.status === "review" ? "Note waiting" : "Note"}: {n.title}
          </h3>
          {(n.status === "transcribing" || n.status === "drafting") && (
            <p className="note">
              {progressText(n.status, n.progress)} You can leave this page; the note is made in the background.
            </p>
          )}
          {n.status === "failed" && (
            <p className="err">
              {n.error}{" "}
              <button type="button" className="btn g" onClick={retry}>
                Try again
              </button>
            </p>
          )}
          {n.sections && (
            <>
              <p className="warn-line" role="note">
                {warningFor(nt)}
              </p>
              <div className="scribe-review">
                <div className="soap">
                  {n.sections.map((x, k) => (
                    <div key={x.title}>
                      <h4>{x.title}</h4>
                      {edit ? (
                        <textarea
                          aria-label={x.title}
                          value={edit[k] ?? ""}
                          onChange={(e) => setEdit(edit.map((v, j) => (j === k ? e.target.value : v)))}
                        />
                      ) : (
                        <p style={{ whiteSpace: "pre-wrap" }}>{x.body || "—"}</p>
                      )}
                    </div>
                  ))}
                  {n.flags.length > 0 && (
                    <div style={{ marginTop: 12 }}>
                      {n.flags.map((f) => (
                        <div key={f} style={{ margin: "4px 0" }}>
                          <span className="pill am">{f}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
                {n.transcript && (
                  <TranscriptPane
                    note={n}
                    drugs={nt.kind === "clinical"}
                    play={(t) => {
                      const a = audioRef.current;
                      if (!a) return;
                      a.currentTime = t;
                      a.play().catch(() => {});
                    }}
                  />
                )}
              </div>
              {n.status === "review" && (
                <label htmlFor="scribe-checked" className="row" style={{ margin: "12px 0 0" }}>
                  <input
                    id="scribe-checked"
                    name="checked"
                    type="checkbox"
                    style={{ width: "auto", minHeight: 0 }}
                    checked={checked}
                    onChange={(e) => setChecked(e.target.checked)}
                  />
                  <b>{CHECKED_LABEL}</b>
                </label>
              )}
            </>
          )}
          <div className="row" style={{ marginTop: 14 }}>
            {n.status === "review" && (
              <>
                <button type="button" className="btn" onClick={approve} disabled={!checked}>
                  Approve
                </button>
                {edit ? (
                  <>
                    <button type="button" className="btn g" onClick={saveEdit}>
                      Save edits
                    </button>
                    <button type="button" className="btn g" onClick={() => setEdit(null)}>
                      Cancel
                    </button>
                  </>
                ) : (
                  <button type="button" className="btn g" onClick={() => setEdit(n.sections!.map((x) => x.body))}>
                    Edit
                  </button>
                )}
                <button type="button" className="btn g" onClick={retry}>
                  Write the note again
                </button>
              </>
            )}
            {n.status === "approved" && (
              <>
                <button type="button" className="btn" onClick={copyNote}>
                  Copy note
                </button>
                <a className="btn g" href={`/api/scribe/${n.id}/export?format=txt`}>
                  Export text
                </a>
                <a className="btn g" href={`/api/scribe/${n.id}/export?format=md`}>
                  Export Markdown
                </a>
              </>
            )}
            {n.hasAudio && n.status !== "transcribing" && (
              <button type="button" className="btn g" onClick={dropAudio}>
                Delete recording now
              </button>
            )}
            <button type="button" className="btn g" onClick={remove}>
              Delete note
            </button>
          </div>
          {n.hasAudio && (
            // biome-ignore lint/a11y/useMediaCaption: a recording has no caption track; the transcript is shown beside it.
            <audio
              ref={audioRef}
              controls
              preload="none"
              src={`/api/scribe/${n.id}/audio`}
              style={{ width: "100%", marginTop: 12 }}
            />
          )}
          <p className="note" style={{ marginTop: 12 }}>
            Nothing leaves Scribe until you check and approve the note and copy or export it.
            {n.audioDeleteAt && n.hasAudio ? ` The recording is deleted ${fmtDate(n.audioDeleteAt)}.` : ""}
            {n.sttModel ? ` Transcribed with ${n.sttModel.split("/")[0]}` : ""}
            {n.noteModel
              ? `${n.sttModel ? "; " : " "}note drafted by ${modelLabel(n.noteModel)}${mode === "saas" ? " through OpenRouter" : ""}.`
              : n.sttModel
                ? "."
                : ""}
          </p>
        </div>
      )}
    </>
  );
}

/**
 * The transcript beside the note: one line per sentence with its time; clicking a line plays the recording from
 * there. Numbers (and, for the clinical template, likely drug names) are highlighted: speech-to-text gets these
 * wrong most often (69% of drug names and doses right in the 17 Dec 2026 test).
 */
function TranscriptPane({ note, drugs, play }: { note: Note; drugs: boolean; play: (t: number) => void }) {
  const lines: Segment[] = note.segments?.length
    ? note.segments
    : [{ start: -1, end: -1, text: note.transcript ?? "" }];
  const canPlay = note.hasAudio && !!note.segments?.length;
  return (
    <div className="transcript">
      <h4>Transcript</h4>
      <p className="note" style={{ margin: "0 0 6px" }}>
        {canPlay ? "Click a sentence to hear it. " : ""}
        {drugs ? "Numbers and likely drug names are marked." : "Numbers are marked."}
      </p>
      <ol>
        {lines.map((s) => {
          let at = 0;
          const body = highlight(s.text, { drugs }).map((p) => {
            const key = `${at}`;
            at += p.text.length;
            return p.mark ? (
              <mark key={key} className={p.mark === "drug" ? "drug" : undefined}>
                {p.text}
              </mark>
            ) : (
              <span key={key}>{p.text}</span>
            );
          });
          return (
            <li key={`${s.start}:${s.text.slice(0, 24)}`}>
              {canPlay && s.start >= 0 ? (
                <button type="button" className="seg" onClick={() => play(s.start)} title="Play from here">
                  <span className="t">{clock(s.start)}</span> {body}
                </button>
              ) : (
                <span className="seg">{body}</span>
              )}
            </li>
          );
        })}
      </ol>
    </div>
  );
}

/** Workspace admins add their own note templates (a name and what the note should contain); everyone can pick them. */
function CustomTemplates({ choices, reload }: { choices: Choices; reload: () => Promise<void> }) {
  const [name, setName] = useState("");
  const [instructions, setInstructions] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  async function run(fn: () => Promise<unknown>) {
    setBusy(true);
    setErr("");
    try {
      await fn();
      await reload();
    } catch (x) {
      setErr((x as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <details className="card" style={{ marginTop: 12 }}>
      <summary>
        <b>Workspace note templates</b> <span className="note">({choices.custom.length})</span>
      </summary>
      <p className="note">Your own templates show in everyone's template list in this workspace.</p>
      {choices.custom.map((t) => (
        <div key={t.id} className="row" style={{ justifyContent: "space-between", margin: "6px 0" }}>
          <span>
            <b>{t.name}</b> <span className="note">{t.instructions.slice(0, 90)}</span>
          </span>
          <button
            type="button"
            className="btn g"
            disabled={busy}
            onClick={async () => {
              if (
                await askConfirm({
                  message: `Remove the template "${t.name}"? Notes already written with it keep their text.`,
                  confirmLabel: "Remove",
                  danger: true,
                })
              )
                run(() => api(`/api/scribe/templates?id=${encodeURIComponent(t.id)}`, { method: "DELETE" }));
            }}
          >
            Remove
          </button>
        </div>
      ))}
      <label htmlFor="tpl-name">Name</label>
      <input id="tpl-name" name="name" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} />
      <label htmlFor="tpl-instructions">What the note should contain</label>
      <textarea
        id="tpl-instructions"
        name="instructions"
        value={instructions}
        maxLength={4000}
        placeholder="e.g. Sections: Attendees, Risks raised, Agreed changes, Owner and date for each change."
        onChange={(e) => setInstructions(e.target.value)}
      />
      <button
        type="button"
        className="btn"
        disabled={busy || !name.trim() || instructions.trim().length < 10}
        onClick={() =>
          run(async () => {
            await api("/api/scribe/templates", { method: "POST", json: { name, instructions } });
            setName("");
            setInstructions("");
          })
        }
      >
        Add template
      </button>
      {err && <p className="err">{err}</p>}
    </details>
  );
}
