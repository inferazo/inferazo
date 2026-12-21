"use client";
import {
  Download,
  FileAudio,
  FilePen,
  FileSpreadsheet,
  FileText,
  Maximize2,
  Plus,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, fmtDate, usd } from "@/lib/client";
import { askConfirm } from "@/lib/in-page-dialog";
import { WhereItRuns } from "@/lib/mode-context";
import { MediaCard } from "./media-card";

/** One row of GET /api/library (lib/server/library.ts LibraryItem). */
export interface LibItem {
  id: string;
  type: "image" | "video" | "audio" | "scribe" | "doc" | "file" | "page" | "creation";
  title: string;
  text: string;
  model: string | null;
  modelName: string | null;
  detail: string | null;
  status: string;
  bytes: number | null;
  createdAt: string;
  createdBy: string;
  createdByEmail: string | null;
  costUsd: number | null;
  url: string | null;
  openHref: string;
  deleteUrl: string | null;
}
export interface LibFilter {
  type: string;
  person: string;
  q: string;
}

function fileSize(n: number): string {
  if (n < 1024 ** 2) return `${Math.max(1, Math.round(n / 1024))} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

export const LIB_TYPES: [string, string][] = [
  ["all", "Everything"],
  ["image", "Pictures"],
  ["video", "Clips"],
  ["audio", "Speech"],
  ["scribe", "Scribe"],
  ["doc", "Docs"],
  ["file", "Files"],
  ["page", "Pages"],
  ["creation", "Carousels & videos"],
];

const FILE_FORMATS: [string, string][] = [
  ["docx", "Word"],
  ["xlsx", "Excel"],
  ["pptx", "PowerPoint"],
  ["pdf", "PDF"],
  ["md", "Markdown"],
];

/** New doc and Create a file with AI (Library → Docs / Files). */
function DocsBar(p: { onMade: () => void }) {
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState("");
  const [ai, setAi] = useState(false);
  const [prompt, setPrompt] = useState("");
  const [format, setFormat] = useState("docx");
  async function newDoc() {
    setBusy("doc");
    setErr("");
    try {
      const r = await api("/api/library/docs", { method: "POST", body: JSON.stringify({ title: "Untitled doc" }) });
      window.location.assign(`/ask/library/docs/${r.doc.id}`);
    } catch (e) {
      setErr((e as Error).message);
      setBusy("");
    }
  }
  async function make() {
    setBusy("ai");
    setErr("");
    try {
      await api("/api/doc-files", { method: "POST", body: JSON.stringify({ prompt, format }) });
      setPrompt("");
      setAi(false);
      p.onMade();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy("");
    }
  }
  return (
    <div className="docs-bar" data-testid="docs-bar">
      <div className="row" style={{ flexWrap: "wrap", gap: 8 }}>
        <button type="button" className="btn small" onClick={newDoc} disabled={!!busy}>
          <Plus size={14} aria-hidden /> {busy === "doc" ? "Opening…" : "New doc"}
        </button>
        <button type="button" className="btn g small" onClick={() => setAi(!ai)} aria-expanded={ai}>
          <Sparkles size={14} aria-hidden /> Create a file with AI
        </button>
      </div>
      {ai && (
        <form
          className="docs-ai"
          onSubmit={(e) => {
            e.preventDefault();
            void make();
          }}
        >
          <label htmlFor="docs-ai-prompt">What should the file hold?</label>
          <textarea
            id="docs-ai-prompt"
            rows={3}
            maxLength={4000}
            value={prompt}
            placeholder="A one-page engagement letter for a new tax client, with our fees table"
            onChange={(e) => setPrompt(e.target.value)}
          />
          <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
            <label className="sr-only" htmlFor="docs-ai-format">
              Format
            </label>
            <select id="docs-ai-format" value={format} onChange={(e) => setFormat(e.target.value)}>
              {FILE_FORMATS.map(([k, l]) => (
                <option key={k} value={k}>
                  {l}
                </option>
              ))}
            </select>
            <button type="submit" className="btn small" disabled={!prompt.trim() || !!busy}>
              {busy === "ai" ? "Making…" : "Make the file"}
            </button>
          </div>
          <p className="note">
            The model writes the content; the file is made in your workspace&apos;s look (Settings → Brand) and kept
            here under Files.
          </p>
          <WhereItRuns work="docs" />
        </form>
      )}
      {err && <p className="err">{err}</p>}
    </div>
  );
}

/** Pure: the same filter the API applies, run in the page so the type, person and search filters are instant. */
export function applyLibFilter(items: LibItem[], f: LibFilter): LibItem[] {
  const q = f.q.trim().toLowerCase();
  return items
    .filter((i) => f.type === "all" || i.type === f.type)
    .filter((i) => f.person === "all" || i.createdBy === f.person)
    .filter((i) => !q || i.title.toLowerCase().includes(q) || i.text.toLowerCase().includes(q))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

const who = (i: LibItem, meId: string) => (i.createdBy === meId ? "You" : (i.createdByEmail ?? "Someone"));
const kb = (b: number | null) =>
  b == null ? null : b > 1_000_000 ? `${(b / 1_000_000).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1000))} kB`;

/** Ask → Library (/ask/library): everything the workspace made in Images, Voice and Scribe. */
export function LibraryView(p: { initialType?: string }) {
  const [items, setItems] = useState<LibItem[] | null>(null);
  const [people, setPeople] = useState<{ id: string; email: string | null }[]>([]);
  const [me, setMe] = useState<{ id: string; admin: boolean }>({ id: "", admin: false });
  const [err, setErr] = useState("");
  const [f, setF] = useState<LibFilter>({
    type: LIB_TYPES.some(([k]) => k === p.initialType) ? (p.initialType as string) : "all",
    person: "all",
    q: "",
  });
  const [open, setOpen] = useState<LibItem | null>(null);

  const load = useCallback(async () => {
    const r = await api("/api/library");
    setItems(r.items);
    setPeople(r.people);
    setMe(r.me);
  }, []);
  useEffect(() => {
    load().catch((e) => setErr(e.message));
  }, [load]);

  const shown = useMemo(() => (items ? applyLibFilter(items, f) : []), [items, f]);

  async function remove(i: LibItem) {
    if (!i.deleteUrl) return;
    if (
      !(await askConfirm({
        message: `Delete "${i.title.slice(0, 60)}"? This can't be undone.`,
        confirmLabel: "Delete",
        danger: true,
      }))
    )
      return;
    setErr("");
    try {
      await api(i.deleteUrl, { method: "DELETE" });
      setItems((cur) => (cur ?? []).filter((x) => !(x.id === i.id && x.type === i.type)));
      setOpen(null);
    } catch (e) {
      setErr((e as Error).message);
    }
  }

  if (!items) return <p className="note">{err || "Loading…"}</p>;
  const visual = shown.filter((i) => i.type === "image" || i.type === "video" || i.type === "creation");
  const listed = shown.filter(
    (i) => i.type === "audio" || i.type === "scribe" || i.type === "doc" || i.type === "file" || i.type === "page",
  );
  return (
    <>
      <p className="note">
        Everything made in this workspace, newest first. Admins can delete anything; everyone else what they made.
        Scribe notes are listed only for the person who recorded them, private docs only for their author.
      </p>
      <div className="lib-filters">
        <fieldset className="opts" aria-label="Type" style={{ border: 0, padding: 0, margin: 0 }}>
          {LIB_TYPES.map(([k, l]) => (
            <button
              key={k}
              type="button"
              className="opt"
              aria-pressed={f.type === k}
              onClick={() => setF({ ...f, type: k })}
            >
              {l}
            </button>
          ))}
        </fieldset>
        <label className="sr-only" htmlFor="lib-person">
          Made by
        </label>
        <select id="lib-person" value={f.person} onChange={(e) => setF({ ...f, person: e.target.value })}>
          <option value="all">Everyone</option>
          {people.map((x) => (
            <option key={x.id} value={x.id}>
              {x.id === me.id ? "You" : (x.email ?? x.id)}
            </option>
          ))}
        </select>
        <label className="sr-only" htmlFor="lib-q">
          Search
        </label>
        <input
          id="lib-q"
          type="search"
          placeholder="Search prompts and titles"
          value={f.q}
          onChange={(e) => setF({ ...f, q: e.target.value })}
        />
      </div>
      {(f.type === "doc" || f.type === "file" || f.type === "all") && <DocsBar onMade={() => void load()} />}
      {err && <p className="err">{err}</p>}
      {shown.length === 0 ? (
        <p className="note">
          {items.length === 0 ? (
            <>
              Nothing made yet. Make a picture in <Link href="/ask/images">Images</Link>, speech in{" "}
              <Link href="/ask/voice">Voice</Link>, a carousel or video in <Link href="/ask/create">Create</Link>, a
              recording in <Link href="/ask/scribe">Scribe</Link>, or a doc here.
            </>
          ) : (
            "Nothing matches these filters."
          )}
        </p>
      ) : null}
      {visual.length > 0 && (
        <div className="gallery" data-testid="lib-grid">
          {visual.map((i) => (
            <MediaCard
              key={`${i.type}:${i.id}`}
              item={{
                id: i.id,
                kind: i.type === "video" ? "video" : "image",
                prompt: i.type === "creation" ? i.title : i.text,
                modelName: i.type === "creation" ? (i.detail ?? "") : (i.modelName ?? ""),
                size: i.detail,
                status: i.status,
                error: null,
                createdAt: i.createdAt,
                url: i.url,
              }}
              onDelete={i.deleteUrl ? () => remove(i) : undefined}
              extra={
                <button
                  type="button"
                  className="icon-btn"
                  aria-label="Open"
                  title="Open with details"
                  onClick={() => setOpen(i)}
                >
                  <Maximize2 size={16} aria-hidden />
                </button>
              }
            />
          ))}
        </div>
      )}
      {listed.length > 0 && (
        <div className="lib-list" data-testid="lib-list">
          {listed.map((i) => (
            <div key={`${i.type}:${i.id}`} className="lib-row">
              {i.type === "audio" ? (
                <FileAudio size={18} aria-hidden />
              ) : i.type === "doc" ? (
                <FilePen size={18} aria-hidden />
              ) : i.type === "file" ? (
                <FileSpreadsheet size={18} aria-hidden />
              ) : (
                <FileText size={18} aria-hidden />
              )}
              {i.type === "doc" || i.type === "page" ? (
                <Link className="lib-open" href={i.openHref}>
                  <div className="lib-title">{i.title}</div>
                  <div className="mc-meta">
                    {[i.type === "doc" ? "Doc" : null, i.detail, who(i, me.id), fmtDate(i.createdAt)]
                      .filter(Boolean)
                      .join(" · ")}
                  </div>
                </Link>
              ) : (
                <button
                  type="button"
                  className="lib-open"
                  onClick={() => (i.type === "file" && i.url ? window.open(i.url, "_blank") : setOpen(i))}
                >
                  <div className="lib-title">{i.title}</div>
                  <div className="mc-meta">
                    {[
                      i.type === "audio" ? "Speech" : i.type === "file" ? i.detail : "Scribe",
                      i.modelName,
                      i.type === "file" && i.bytes ? fileSize(i.bytes) : null,
                      who(i, me.id),
                      fmtDate(i.createdAt),
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </div>
                </button>
              )}
              <span className="mc-actions">
                {i.url && (
                  <a
                    className="icon-btn"
                    href={i.type === "file" ? i.url : `${i.url}?download=1`}
                    aria-label="Download"
                    title="Download"
                  >
                    <Download size={16} aria-hidden />
                  </a>
                )}
                {i.deleteUrl && (
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label="Delete"
                    title="Delete"
                    onClick={() => remove(i)}
                  >
                    <Trash2 size={16} aria-hidden />
                  </button>
                )}
              </span>
            </div>
          ))}
        </div>
      )}
      {open && <LibraryViewer item={open} meId={me.id} onClose={() => setOpen(null)} onDelete={() => remove(open)} />}
    </>
  );
}

/** The large view: picture, video player or audio player, with who made it, the model, size, time and cost. */
export function LibraryViewer(p: { item: LibItem; meId: string; onClose: () => void; onDelete: () => void }) {
  const i = p.item;
  const close = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    close.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") p.onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [p.onClose]);
  const rows: [string, string | null][] = [
    ["Made by", who(i, p.meId)],
    ["When", fmtDate(i.createdAt)],
    ["Model", i.modelName],
    [
      i.type === "audio"
        ? "Voice"
        : i.type === "scribe"
          ? "Status"
          : i.type === "file"
            ? "Format"
            : i.type === "creation"
              ? "Kind"
              : "Size",
      i.detail,
    ],
    ["File", kb(i.bytes)],
    ["Cost", i.costUsd != null ? usd(i.costUsd) : null],
  ];
  return (
    <div className="lib-view" role="dialog" aria-modal="true" aria-label={i.title}>
      <div className="lib-sheet">
        <div className="row" style={{ justifyContent: "space-between", marginBottom: 8 }}>
          <strong className="lib-title">{i.title}</strong>
          <button ref={close} type="button" className="icon-btn" aria-label="Close" onClick={p.onClose}>
            <X size={18} aria-hidden />
          </button>
        </div>
        {i.url && (i.type === "image" || i.type === "creation") && (
          // biome-ignore lint/performance/noImgElement: tenant files behind auth, not static assets
          <img src={i.url} alt={i.text} />
        )}
        {i.url && i.type === "video" && (
          // biome-ignore lint/a11y/useMediaCaption: generated clips have no speech
          <video src={i.url} controls playsInline preload="metadata" />
        )}
        {i.url && (i.type === "audio" || i.type === "scribe") && (
          // biome-ignore lint/a11y/useMediaCaption: the text is shown below
          <audio src={i.url} controls preload="metadata" />
        )}
        {i.url && i.type === "file" && <p className="note">{i.text}</p>}
        {!i.url && <p className="note">{i.status === "running" ? "Still being made." : "No file to show."}</p>}
        {i.type !== "scribe" && i.type !== "file" && <p style={{ whiteSpace: "pre-wrap" }}>{i.text}</p>}
        <dl>
          {rows
            .filter(([, v]) => v)
            .map(([k, v]) => (
              <div key={k} style={{ display: "contents" }}>
                <dt>{k}</dt>
                <dd>{v}</dd>
              </div>
            ))}
        </dl>
        <div className="row" style={{ marginTop: 12, flexWrap: "wrap" }}>
          {i.url && i.type !== "creation" && (
            <a className="btn g small" href={`${i.url}?download=1`}>
              <Download size={14} aria-hidden /> Download
            </a>
          )}
          {i.type !== "file" && (
            <Link className="btn g small" href={i.openHref}>
              Open in{" "}
              {i.type === "audio"
                ? "Voice"
                : i.type === "scribe"
                  ? "Scribe"
                  : i.type === "creation"
                    ? "Create"
                    : "Images"}
            </Link>
          )}
          {i.deleteUrl && (
            <button type="button" className="btn g small" onClick={p.onDelete}>
              <Trash2 size={14} aria-hidden /> Delete
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
