"use client";
import { TableKit } from "@tiptap/extension-table";
import { Markdown } from "@tiptap/markdown";
import { EditorContent, useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import {
  ArrowLeft,
  Bold,
  Download,
  Heading1,
  Heading2,
  Italic,
  List,
  ListOrdered,
  Quote,
  Redo2,
  Table,
  Trash2,
  Undo2,
} from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, fmtDate } from "@/lib/client";
import { askConfirm } from "@/lib/in-page-dialog";
import { WhereItRuns } from "@/lib/mode-context";

/** GET /api/library/docs/[id] (lib/server/docs.ts getDoc). */
interface DocData {
  doc: {
    id: string;
    title: string;
    body: string;
    version: number;
    visibility: "private" | "workspace";
    workspaceCanEdit: boolean;
    createdByLabel: string | null;
    updatedByLabel: string | null;
    updatedAt: string;
    inKnowledge: boolean;
    canEdit: boolean;
    canManage: boolean;
  };
  comments: {
    id: string;
    quote: string | null;
    body: string;
    authorLabel: string | null;
    resolved: boolean;
    createdAt: string;
    canDelete: boolean;
  }[];
  suggestions: Suggestion[];
}
export interface Suggestion {
  id: string;
  instruction: string;
  changes: { id: number; at: number; before: string[]; after: string[] }[];
  createdByLabel?: string | null;
  stale: boolean;
}
interface Version {
  version: number;
  title: string;
  savedByLabel: string | null;
  note: string | null;
  chars: number;
  createdAt: string;
}

type Panel = "ask" | "comments" | "versions" | "share" | "export";
const PANELS: [Panel, string][] = [
  ["ask", "Edit by asking"],
  ["comments", "Comments"],
  ["versions", "Versions"],
  ["share", "Sharing"],
  ["export", "Export"],
];

/** One suggestion: each change with what goes and what comes, ticked by default; accept the ticked ones. */
export function SuggestionCard(p: {
  s: Suggestion;
  disabled?: boolean;
  onDecide: (accept: number[]) => Promise<void>;
}) {
  const [on, setOn] = useState<Set<number>>(() => new Set(p.s.changes.map((c) => c.id)));
  const [busy, setBusy] = useState(false);
  const go = async (accept: number[]) => {
    setBusy(true);
    try {
      await p.onDecide(accept);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="doc-sugg" data-testid="suggestion">
      <div className="mc-meta">
        {p.s.createdByLabel ? `${p.s.createdByLabel}: ` : ""}
        {p.s.instruction}
      </div>
      {p.s.stale && <p className="err">The doc changed since this was suggested; ask again.</p>}
      {p.s.changes.map((c) => (
        <label key={c.id} className="doc-chg">
          <input
            type="checkbox"
            checked={on.has(c.id)}
            disabled={p.s.stale}
            onChange={(e) => {
              const n = new Set(on);
              if (e.target.checked) n.add(c.id);
              else n.delete(c.id);
              setOn(n);
            }}
          />
          <span>
            {c.before.map((b, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: a change's blocks never move
              <del key={`b${i}`} className="chg-before">
                {b}
              </del>
            ))}
            {c.after.map((a, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: a change's blocks never move
              <ins key={`a${i}`} className="chg-after">
                {a}
              </ins>
            ))}
          </span>
        </label>
      ))}
      <div className="row" style={{ gap: 8, marginTop: 8 }}>
        <button
          type="button"
          className="btn small"
          disabled={busy || p.disabled || p.s.stale || on.size === 0}
          onClick={() => go([...on])}
        >
          Accept {on.size === p.s.changes.length ? "all" : `${on.size} of ${p.s.changes.length}`}
        </button>
        <button type="button" className="btn g small" disabled={busy} onClick={() => go([])}>
          Reject all
        </button>
      </div>
    </div>
  );
}

/** Ask → Library → a Doc: TipTap editor (Markdown in and out), save with versions, comments, edit by asking, export. */
export function DocEditor(p: { id: string }) {
  const [data, setData] = useState<DocData | null>(null);
  const [title, setTitle] = useState("");
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState("");
  const [panel, setPanel] = useState<Panel>("ask");
  const version = useRef(0);

  const editor = useEditor({
    extensions: [StarterKit, TableKit.configure({ table: { resizable: false } }), Markdown],
    content: "",
    contentType: "markdown",
    immediatelyRender: false,
    editable: false,
    onUpdate: () => setDirty(true),
  });

  const load = useCallback(async () => {
    const d = (await api(`/api/library/docs/${p.id}`)) as DocData;
    setData(d);
    setTitle(d.doc.title);
    version.current = d.doc.version;
    return d;
  }, [p.id]);

  // Put the loaded text into the editor (on open and after accepting changes or restoring a version).
  const show = useCallback(
    (d: DocData) => {
      if (!editor) return;
      editor.setEditable(d.doc.canEdit);
      editor.commands.setContent(d.doc.body, { contentType: "markdown", emitUpdate: false });
      setDirty(false);
    },
    [editor],
  );

  useEffect(() => {
    if (!editor) return;
    load()
      .then(show)
      .catch((e) => setErr((e as Error).message));
  }, [editor, load, show]);

  const save = useCallback(async () => {
    if (!editor || !data?.doc.canEdit) return;
    setSaving(true);
    setErr("");
    try {
      const r = await api(`/api/library/docs/${p.id}`, {
        method: "PUT",
        body: JSON.stringify({ title, body: editor.getMarkdown(), baseVersion: version.current }),
      });
      version.current = r.doc.version;
      setData((cur) => (cur ? { ...cur, doc: { ...cur.doc, ...r.doc, body: r.doc.body } } : cur));
      setDirty(false);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setSaving(false);
    }
  }, [editor, data?.doc.canEdit, p.id, title]);

  // Save a few seconds after typing stops, and on Ctrl/Cmd+S.
  useEffect(() => {
    if (!dirty || saving) return;
    const t = setTimeout(() => void save(), 4000);
    return () => clearTimeout(t);
  }, [dirty, saving, save]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "s") {
        e.preventDefault();
        void save();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [save]);

  if (!data) return <p className="note">{err || "Loading…"}</p>;
  const d = data.doc;
  const cmd = () => editor?.chain().focus();
  const tools: [string, React.ReactNode, () => void, boolean][] = editor
    ? [
        ["Bold", <Bold key="b" size={16} />, () => cmd()?.toggleBold().run(), editor.isActive("bold")],
        ["Italic", <Italic key="i" size={16} />, () => cmd()?.toggleItalic().run(), editor.isActive("italic")],
        [
          "Heading",
          <Heading1 key="h1" size={16} />,
          () => cmd()?.toggleHeading({ level: 1 }).run(),
          editor.isActive("heading", { level: 1 }),
        ],
        [
          "Subheading",
          <Heading2 key="h2" size={16} />,
          () => cmd()?.toggleHeading({ level: 2 }).run(),
          editor.isActive("heading", { level: 2 }),
        ],
        [
          "Bullet list",
          <List key="ul" size={16} />,
          () => cmd()?.toggleBulletList().run(),
          editor.isActive("bulletList"),
        ],
        [
          "Numbered list",
          <ListOrdered key="ol" size={16} />,
          () => cmd()?.toggleOrderedList().run(),
          editor.isActive("orderedList"),
        ],
        ["Quote", <Quote key="q" size={16} />, () => cmd()?.toggleBlockquote().run(), editor.isActive("blockquote")],
        [
          "Table",
          <Table key="t" size={16} />,
          () => cmd()?.insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run(),
          false,
        ],
        ["Undo", <Undo2 key="u" size={16} />, () => cmd()?.undo().run(), false],
        ["Redo", <Redo2 key="r" size={16} />, () => cmd()?.redo().run(), false],
      ]
    : [];

  return (
    <div className="doc-page">
      <div className="doc-main">
        <div className="row" style={{ gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          <Link className="icon-btn" href="/ask/library?type=doc" aria-label="Back to Docs" title="Back to Docs">
            <ArrowLeft size={18} aria-hidden />
          </Link>
          <label className="sr-only" htmlFor="doc-title">
            Title
          </label>
          <input
            id="doc-title"
            className="doc-title"
            value={title}
            maxLength={200}
            readOnly={!d.canEdit}
            onChange={(e) => {
              setTitle(e.target.value);
              setDirty(true);
            }}
          />
          <span className="mc-meta" aria-live="polite">
            {!d.canEdit ? "Read only" : saving ? "Saving…" : dirty ? "Not saved yet" : `Saved · version ${d.version}`}
          </span>
          {d.canEdit && (
            <button type="button" className="btn small" onClick={() => void save()} disabled={saving || !dirty}>
              Save
            </button>
          )}
          {d.canManage && (
            <button
              type="button"
              className="icon-btn"
              aria-label="Delete doc"
              title="Delete doc"
              onClick={async () => {
                if (
                  !(await askConfirm({
                    message: `Delete "${d.title.slice(0, 60)}" and all its versions? This can't be undone.`,
                    confirmLabel: "Delete",
                    danger: true,
                  }))
                )
                  return;
                try {
                  await api(`/api/library/docs/${d.id}`, { method: "DELETE" });
                  window.location.assign("/ask/library?type=doc");
                } catch (e) {
                  setErr((e as Error).message);
                }
              }}
            >
              <Trash2 size={16} aria-hidden />
            </button>
          )}
        </div>
        <div className="mc-meta" style={{ margin: "4px 0 8px" }}>
          {d.visibility === "workspace" ? "Shared with the workspace" : "Private: only you and admins"}
          {d.inKnowledge ? " · Ask can cite it" : ""} · changed {fmtDate(d.updatedAt)}
          {d.updatedByLabel ? ` by ${d.updatedByLabel}` : ""}
        </div>
        {err && <p className="err">{err}</p>}
        {d.canEdit && (
          <div className="doc-toolbar" role="toolbar" aria-label="Formatting">
            {tools.map(([name, icon, run, active]) => (
              <button
                key={name}
                type="button"
                className="icon-btn"
                aria-label={name}
                title={name}
                aria-pressed={active}
                onClick={run}
              >
                {icon}
              </button>
            ))}
          </div>
        )}
        <div className="doc-editor">
          <EditorContent editor={editor} />
        </div>
      </div>
      <aside className="doc-side" aria-label="Doc tools">
        <fieldset className="opts" aria-label="Panel" style={{ border: 0, padding: 0, margin: 0 }}>
          {PANELS.filter(([k]) => k !== "share" || d.canManage).map(([k, l]) => (
            <button key={k} type="button" className="opt" aria-pressed={panel === k} onClick={() => setPanel(k)}>
              {l}
              {k === "ask" && data.suggestions.length ? ` (${data.suggestions.length})` : ""}
              {k === "comments" && data.comments.filter((c) => !c.resolved).length
                ? ` (${data.comments.filter((c) => !c.resolved).length})`
                : ""}
            </button>
          ))}
        </fieldset>
        {panel === "ask" && (
          <AskPanel
            data={data}
            dirty={dirty}
            onSuggested={(s) => setData({ ...data, suggestions: [s, ...data.suggestions] })}
            onDecided={async () => show(await load())}
          />
        )}
        {panel === "comments" && (
          <CommentsPanel
            data={data}
            selection={() =>
              editor ? editor.state.doc.textBetween(editor.state.selection.from, editor.state.selection.to, " ") : ""
            }
            reload={async () => void (await load())}
          />
        )}
        {panel === "versions" && (
          <VersionsPanel
            id={d.id}
            current={d.version}
            canEdit={d.canEdit}
            dirty={dirty}
            onRestored={async () => show(await load())}
          />
        )}
        {panel === "share" && d.canManage && <SharePanel data={data} onChange={(doc) => setData({ ...data, doc })} />}
        {panel === "export" && <ExportPanel id={d.id} dirty={dirty} />}
      </aside>
    </div>
  );
}

function AskPanel(p: {
  data: DocData;
  dirty: boolean;
  onSuggested: (s: Suggestion) => void;
  onDecided: () => Promise<void>;
}) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const d = p.data.doc;
  if (!d.canEdit) return <p className="note">You can read this doc but not change it.</p>;
  async function ask() {
    setBusy(true);
    setMsg("");
    try {
      const r = await api(`/api/library/docs/${d.id}/ask-edit`, {
        method: "POST",
        body: JSON.stringify({ instruction: text }),
      });
      if (r.suggestion) {
        p.onSuggested(r.suggestion);
        setText("");
      } else setMsg(r.message);
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void ask();
        }}
      >
        <label htmlFor="doc-ask">Say what to change</label>
        <textarea
          id="doc-ask"
          rows={3}
          maxLength={2000}
          value={text}
          placeholder="Make the second paragraph shorter and add a table of the fees"
          onChange={(e) => setText(e.target.value)}
        />
        <button type="submit" className="btn small" disabled={busy || !text.trim() || p.dirty}>
          {busy ? "Asking…" : "Suggest changes"}
        </button>
        {p.dirty && <p className="note">Save first, so the suggestion starts from your latest text.</p>}
        <p className="note">The changes are shown here first. Nothing changes until you accept them.</p>
        <WhereItRuns work="docs" />
      </form>
      {msg && <p className="err">{msg}</p>}
      {p.data.suggestions.map((s) => (
        <SuggestionCard
          key={s.id}
          s={s}
          disabled={p.dirty}
          onDecide={async (accept) => {
            try {
              await api(`/api/library/docs/${d.id}/suggestions/${s.id}`, {
                method: "POST",
                body: JSON.stringify({ accept }),
              });
            } catch (e) {
              setMsg((e as Error).message);
            }
            await p.onDecided();
          }}
        />
      ))}
    </div>
  );
}

function CommentsPanel(p: { data: DocData; selection: () => string; reload: () => Promise<void> }) {
  const [text, setText] = useState("");
  const [quote, setQuote] = useState("");
  const [err, setErr] = useState("");
  const d = p.data.doc;
  const act = async (f: () => Promise<unknown>) => {
    setErr("");
    try {
      await f();
      await p.reload();
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  return (
    <div>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void act(async () => {
            await api(`/api/library/docs/${d.id}/comments`, {
              method: "POST",
              body: JSON.stringify({ body: text, quote }),
            });
            setText("");
            setQuote("");
          });
        }}
      >
        <label htmlFor="doc-comment">Comment</label>
        {quote && <blockquote className="doc-quote">{quote}</blockquote>}
        <textarea id="doc-comment" rows={2} maxLength={4000} value={text} onChange={(e) => setText(e.target.value)} />
        <div className="row" style={{ gap: 8 }}>
          <button type="submit" className="btn small" disabled={!text.trim()}>
            Add comment
          </button>
          <button type="button" className="btn g small" onClick={() => setQuote(p.selection().slice(0, 1000))}>
            On the selected text
          </button>
        </div>
      </form>
      {err && <p className="err">{err}</p>}
      {p.data.comments.length === 0 && <p className="note">No comments yet.</p>}
      {p.data.comments.map((c) => (
        <div key={c.id} className={`doc-comment${c.resolved ? " resolved" : ""}`}>
          {c.quote && <blockquote className="doc-quote">{c.quote}</blockquote>}
          <p style={{ whiteSpace: "pre-wrap", margin: "4px 0" }}>{c.body}</p>
          <div className="mc-meta">
            {c.authorLabel} · {fmtDate(c.createdAt)}
            {c.resolved ? " · resolved" : ""}
          </div>
          <div className="row" style={{ gap: 6 }}>
            {d.canEdit && (
              <button
                type="button"
                className="btn g small"
                onClick={() =>
                  act(() =>
                    api(`/api/library/docs/${d.id}/comments/${c.id}`, {
                      method: "PATCH",
                      body: JSON.stringify({ resolved: !c.resolved }),
                    }),
                  )
                }
              >
                {c.resolved ? "Reopen" : "Resolve"}
              </button>
            )}
            {c.canDelete && (
              <button
                type="button"
                className="icon-btn"
                aria-label="Delete comment"
                onClick={() => act(() => api(`/api/library/docs/${d.id}/comments/${c.id}`, { method: "DELETE" }))}
              >
                <Trash2 size={14} aria-hidden />
              </button>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}

function VersionsPanel(p: {
  id: string;
  current: number;
  canEdit: boolean;
  dirty: boolean;
  onRestored: () => Promise<void>;
}) {
  const [list, setList] = useState<Version[] | null>(null);
  const [open, setOpen] = useState<{ version: number; body: string } | null>(null);
  const [err, setErr] = useState("");
  // biome-ignore lint/correctness/useExhaustiveDependencies: reload when the doc's version changes
  useEffect(() => {
    api(`/api/library/docs/${p.id}/versions`)
      .then((r) => setList(r.versions))
      .catch((e) => setErr(e.message));
  }, [p.id, p.current]);
  const NOTE: Record<string, string> = {
    created: "created",
    saved: "saved",
    restored: "restored an earlier version",
    suggestion: "accepted suggested changes",
  };
  return (
    <div>
      {err && <p className="err">{err}</p>}
      {!list && !err && <p className="note">Loading…</p>}
      {list?.map((v) => (
        <div key={v.version} className="doc-version">
          <div>
            <strong>Version {v.version}</strong>
            {v.version === p.current ? " (now)" : ""}
          </div>
          <div className="mc-meta">
            {[v.savedByLabel, NOTE[v.note ?? ""] ?? v.note, fmtDate(v.createdAt), `${v.chars} characters`]
              .filter(Boolean)
              .join(" · ")}
          </div>
          <div className="row" style={{ gap: 6 }}>
            <button
              type="button"
              className="btn g small"
              onClick={async () => {
                const r = await api(`/api/library/docs/${p.id}/versions/${v.version}`);
                setOpen({ version: v.version, body: r.body });
              }}
            >
              View
            </button>
            {p.canEdit && v.version !== p.current && (
              <button
                type="button"
                className="btn g small"
                disabled={p.dirty}
                title={p.dirty ? "Save first" : undefined}
                onClick={async () => {
                  try {
                    await api(`/api/library/docs/${p.id}/versions/${v.version}`, { method: "POST" });
                    await p.onRestored();
                  } catch (e) {
                    setErr((e as Error).message);
                  }
                }}
              >
                Restore
              </button>
            )}
          </div>
        </div>
      ))}
      {open && (
        <div className="lib-view" role="dialog" aria-modal="true" aria-label={`Version ${open.version}`}>
          <div className="lib-sheet">
            <div className="row" style={{ justifyContent: "space-between" }}>
              <strong>Version {open.version}</strong>
              <button type="button" className="btn g small" onClick={() => setOpen(null)}>
                Close
              </button>
            </div>
            <pre className="doc-version-body">{open.body}</pre>
          </div>
        </div>
      )}
    </div>
  );
}

function SharePanel(p: { data: DocData; onChange: (d: DocData["doc"]) => void }) {
  const d = p.data.doc;
  const [err, setErr] = useState("");
  const put = async (b: object) => {
    setErr("");
    try {
      const r = await api(`/api/library/docs/${d.id}/share`, { method: "PUT", body: JSON.stringify(b) });
      p.onChange({ ...d, ...r.doc, body: d.body });
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  return (
    <div>
      <fieldset style={{ border: 0, padding: 0 }}>
        <legend>Who can see it</legend>
        <label className="row" style={{ gap: 6 }}>
          <input
            type="radio"
            name="vis"
            checked={d.visibility === "private"}
            onChange={() => put({ visibility: "private" })}
          />
          Only me (and workspace admins)
        </label>
        <label className="row" style={{ gap: 6 }}>
          <input
            type="radio"
            name="vis"
            checked={d.visibility === "workspace"}
            onChange={() => put({ visibility: "workspace" })}
          />
          Everyone in the workspace, and bots
        </label>
      </fieldset>
      {d.visibility === "workspace" && (
        <label className="row" style={{ gap: 6 }}>
          <input
            type="checkbox"
            checked={d.workspaceCanEdit}
            onChange={(e) => put({ workspaceCanEdit: e.target.checked })}
          />
          Members can edit (else they read and comment)
        </label>
      )}
      <p className="note">
        A shared doc becomes part of the workspace&apos;s knowledge: Ask and bots can find and cite it. A private doc
        never does. Bots only suggest changes; a person accepts them.
      </p>
      {err && <p className="err">{err}</p>}
    </div>
  );
}

function ExportPanel(p: { id: string; dirty: boolean }) {
  const [msg, setMsg] = useState("");
  const formats: [string, string][] = [
    ["docx", "Word"],
    ["pdf", "PDF"],
    ["md", "Markdown"],
  ];
  return (
    <div>
      {p.dirty && <p className="note">Save first: the export uses the saved text.</p>}
      <p className="note">In your workspace&apos;s look (Settings → Brand): logo, colours and font.</p>
      {formats.map(([f, l]) => (
        <div key={f} className="row" style={{ gap: 8, marginBottom: 6 }}>
          <a className="btn g small" href={`/api/library/docs/${p.id}/export?format=${f}`}>
            <Download size={14} aria-hidden /> {l}
          </a>
          <button
            type="button"
            className="btn g small"
            onClick={async () => {
              setMsg("");
              try {
                const r = await api(`/api/library/docs/${p.id}/export`, {
                  method: "POST",
                  body: JSON.stringify({ format: f }),
                });
                setMsg(`Saved ${r.file.filename} to Library → Files.`);
              } catch (e) {
                setMsg((e as Error).message);
              }
            }}
          >
            Save a {l} copy to the Library
          </button>
        </div>
      ))}
      {msg && <p className="note">{msg}</p>}
    </div>
  );
}
