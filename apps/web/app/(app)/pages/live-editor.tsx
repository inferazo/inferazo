"use client";
import { useEffect, useState } from "react";
import { api } from "@/lib/client";

interface Options {
  sources: {
    id: string;
    name: string;
    kind: string;
    writable: boolean;
    tables: { name: string; columns: string[] }[];
  }[];
  questions: { id: string; title: string; sourceId: string }[];
  routines: { id: string; name: string }[];
  bots: { id: string; name: string }[];
  connectorTools: { name: string; connector: string; description: string }[];
}

type Kind = "table" | "chart" | "button-routine" | "button-bot" | "form-table" | "form-routine" | "text";
const KINDS: { id: Kind; label: string }[] = [
  { id: "table", label: "Table of live data" },
  { id: "chart", label: "Chart of live data" },
  { id: "button-routine", label: "Button that runs a routine" },
  { id: "button-bot", label: "Button that asks a bot" },
  { id: "form-table", label: "Form that adds a row to a new table" },
  { id: "form-routine", label: "Form that runs a routine" },
  { id: "text", label: "Text" },
];

const blocksOf = (json: string): Record<string, unknown>[] => {
  try {
    const v = JSON.parse(json);
    return Array.isArray(v) ? v : Array.isArray(v?.blocks) ? v.blocks : [];
  } catch {
    return [];
  }
};

/**
 * The live blocks editor (docs/guides/pages.md "Live pages"): "Add a block" builds one block from what you may use
 * (lib/server/live-pages.ts liveOptions); the JSON underneath is the page, editable as is. The server checks it again.
 */
export function LiveEditor({
  initial,
  title: initialTitle,
  saveLabel,
  onSave,
  busy,
}: {
  initial: string;
  title?: string | null;
  saveLabel: string;
  onSave: (title: string, blocks: unknown) => void;
  busy: boolean;
}) {
  const [json, setJson] = useState(initial);
  const [title, setTitle] = useState(initialTitle ?? "");
  const [opts, setOpts] = useState<Options | null>(null);
  const [kind, setKind] = useState<Kind>("table");
  const [pick, setPick] = useState("");
  const [sql, setSql] = useState("");
  const [label, setLabel] = useState("");
  const [fields, setFields] = useState("");
  const [err, setErr] = useState("");
  useEffect(() => {
    api<Options>("/api/pages/live-options")
      .then(setOpts)
      .catch((e) => setErr(e.message));
  }, []);

  function add() {
    setErr("");
    const list = blocksOf(json);
    const id = `${kind.split("-")[0]}${list.length + 1}`;
    let b: Record<string, unknown> | null = null;
    if (kind === "text") b = { id, type: "text", text: label || "Text" };
    else if (kind === "table" || kind === "chart") {
      let source: Record<string, unknown> | null = null;
      if (pick.startsWith("q:")) source = { kind: "question", questionId: pick.slice(2) };
      else if (pick.startsWith("s:")) {
        if (!sql.trim()) return setErr("Write the query for this data source");
        source = { kind: "sql", sourceId: pick.slice(2), sql };
      } else if (pick.startsWith("t:")) source = { kind: "connector", tool: pick.slice(2), args: {} };
      if (!source) return setErr("Pick where the data comes from");
      b = { id, type: kind, title: label || undefined, source, ...(kind === "table" ? { refreshMinutes: 15 } : {}) };
    } else if (kind === "button-routine" || kind === "form-routine") {
      if (!pick) return setErr("Pick a routine");
      b =
        kind === "button-routine"
          ? { id, type: "button", label: label || "Run", action: { kind: "routine", routineId: pick } }
          : {
              id,
              type: "form",
              title: label || undefined,
              fields: parseFields(fields),
              target: { kind: "routine", routineId: pick },
            };
    } else if (kind === "button-bot") {
      if (!pick || !sql.trim()) return setErr("Pick a bot and say what to ask it");
      b = { id, type: "button", label: label || "Ask", action: { kind: "ask_bot", botId: pick, prompt: sql } };
    } else if (kind === "form-table") {
      b = {
        id,
        type: "form",
        title: label || "Form",
        fields: parseFields(fields),
        target: { kind: "new_table", name: label || "Form" },
      };
    }
    if (!b) return;
    if (b.type === "form" && (b.fields as unknown[]).length === 0) return setErr("List the form's fields");
    setJson(JSON.stringify({ blocks: [...list, b] }, null, 2));
    setLabel("");
    setSql("");
    setFields("");
    setPick("");
  }

  const dataPicks = opts
    ? [
        ...opts.questions.map((q) => ({ v: `q:${q.id}`, l: `Saved question: ${q.title}` })),
        ...opts.sources.map((s) => ({ v: `s:${s.id}`, l: `Data source: ${s.name} (write a query)` })),
        ...opts.connectorTools.map((t) => ({ v: `t:${t.name}`, l: `${t.connector}: ${t.name.split("__")[1]}` })),
      ]
    : [];
  const src = pick.startsWith("s:") ? opts?.sources.find((s) => s.id === pick.slice(2)) : null;

  return (
    <div className="card live-editor">
      <label className="note">
        Title
        <input aria-label="Page title" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={120} />
      </label>
      <fieldset className="live-add">
        <legend>Add a block</legend>
        <select
          aria-label="Block type"
          value={kind}
          onChange={(e) => {
            setKind(e.target.value as Kind);
            setPick("");
          }}
        >
          {KINDS.map((k) => (
            <option key={k.id} value={k.id}>
              {k.label}
            </option>
          ))}
        </select>
        {(kind === "table" || kind === "chart") && (
          <select aria-label="Data" value={pick} onChange={(e) => setPick(e.target.value)}>
            <option value="">Where the data comes from…</option>
            {dataPicks.map((p) => (
              <option key={p.v} value={p.v}>
                {p.l}
              </option>
            ))}
          </select>
        )}
        {(kind === "button-routine" || kind === "form-routine") && (
          <select aria-label="Routine" value={pick} onChange={(e) => setPick(e.target.value)}>
            <option value="">Routine…</option>
            {opts?.routines.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
              </option>
            ))}
          </select>
        )}
        {kind === "button-bot" && (
          <select aria-label="Bot" value={pick} onChange={(e) => setPick(e.target.value)}>
            <option value="">Bot…</option>
            {opts?.bots.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
          </select>
        )}
        <input
          aria-label={kind.startsWith("button") ? "Button label" : kind === "text" ? "Text" : "Block title"}
          placeholder={kind.startsWith("button") ? "Button label" : kind === "text" ? "Text (markdown)" : "Title"}
          value={label}
          onChange={(e) => setLabel(e.target.value)}
        />
        {(src || kind === "button-bot") && (
          <textarea
            aria-label={kind === "button-bot" ? "What to ask the bot" : "Query"}
            rows={2}
            placeholder={
              kind === "button-bot"
                ? "What to ask the bot when pressed"
                : `select … from ${src?.tables[0]?.name ?? "table"} (read only)`
            }
            value={sql}
            onChange={(e) => setSql(e.target.value)}
          />
        )}
        {src && (
          <p className="note">Tables: {src.tables.map((t) => `${t.name} (${t.columns.join(", ")})`).join("; ")}</p>
        )}
        {kind.startsWith("form") && (
          <input
            aria-label="Form fields"
            placeholder="Fields: client, amount:number, due:date, status:open|paid"
            value={fields}
            onChange={(e) => setFields(e.target.value)}
          />
        )}
        <button type="button" className="btn g" onClick={add}>
          Add block
        </button>
      </fieldset>
      <details>
        <summary className="note">The blocks as JSON</summary>
        <textarea
          aria-label="Blocks JSON"
          rows={12}
          spellCheck={false}
          value={json}
          onChange={(e) => setJson(e.target.value)}
        />
      </details>
      <p className="note">{blocksOf(json).length} blocks. Each runs with the permissions of whoever opens the page.</p>
      {err && <p className="err">{err}</p>}
      <button
        type="button"
        className="btn"
        disabled={busy || blocksOf(json).length === 0}
        onClick={() => onSave(title, blocksOf(json))}
      >
        {busy ? "Saving…" : saveLabel}
      </button>
    </div>
  );
}

/** "client, amount:number, status:open|paid" → form fields. */
export function parseFields(s: string) {
  return s
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean)
    .slice(0, 12)
    .map((x) => {
      const [rawName = "", rawType = "text"] = x.split(":").map((p) => p.trim());
      const name = rawName.replace(/[^A-Za-z0-9_ ]/g, "").replace(/^[^A-Za-z_]+/, "") || "field";
      const options = rawType.includes("|")
        ? rawType
            .split("|")
            .map((o) => o.trim())
            .filter(Boolean)
        : null;
      const type = options
        ? "select"
        : ["number", "date", "email", "textarea", "text"].includes(rawType)
          ? rawType
          : "text";
      return { name, label: rawName || name, type, ...(options ? { options } : {}) };
    });
}
