/**
 * Live pages (gap list item 10): a page made of declarative blocks, kept as JSON in page_versions.content (kind
 * "live"). There is no page JavaScript at all: the app draws each block itself and runs it on the server when someone
 * opens the page or presses a button (apps/web/lib/server/live-pages.ts).
 *
 * Blocks:
 * - text:   markdown, shown as is.
 * - table / chart: rows from a saved Data question, a read-only SQL query on a Data source, or a connector's read
 *   tool. Refreshed each time the page opens, and every `refreshMinutes` while it stays open (5 to 1,440).
 * - button: runs a routine, or asks a bot (`prompt`); the bot's answer is shown under the button.
 * - form:   a few fields; sending it adds a row to a table of an uploaded Data file, or runs a routine with the values.
 *
 * `runAsOwner` (per block, off unless the page's owner turns it on): on a page shared by link, the block runs as the
 * owner for visitors who are not signed in. Without it, a link visitor sees "Sign in to see this" and nothing runs.
 *
 * This file is pure (no database): parseLiveDoc() checks a block list from a person, a bot or an old version.
 */

export const LIVE_MAX_BLOCKS = 30;
export const LIVE_MAX_FIELDS = 12;
const ID = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const UUIDISH = /^[A-Za-z0-9_-]{1,80}$/;
const TOOL = /^[A-Za-z0-9_.-]{1,60}__[A-Za-z0-9_.-]{1,80}$/;
const FIELD = /^[A-Za-z_][A-Za-z0-9_ ]{0,39}$/;

export type LiveSource =
  /** A saved Data question (its SQL is checked again on every run). */
  | { kind: "question"; questionId: string }
  /** A Data source and one read-only query. */
  | { kind: "sql"; sourceId: string; sql: string }
  /** A connector's read tool through the gateway, e.g. "quickbooks__list_invoices". */
  | { kind: "connector"; tool: string; args: Record<string, unknown> };

export interface LiveField {
  name: string;
  label: string;
  type: "text" | "number" | "date" | "email" | "textarea" | "select";
  required: boolean;
  options?: string[];
}

export type LiveAction = { kind: "routine"; routineId: string } | { kind: "ask_bot"; botId: string; prompt: string };

export type FormTarget =
  { kind: "data_table"; sourceId: string; table: string } | { kind: "routine"; routineId: string };

interface Base {
  id: string;
  title?: string;
  /** On a link: run as the page's owner for visitors who are not signed in (the owner turns this on per block). */
  runAsOwner?: boolean;
}

export type LiveBlock =
  | { id: string; type: "text"; text: string }
  | (Base & { type: "table"; source: LiveSource; refreshMinutes?: number; maxRows: number })
  | (Base & {
      type: "chart";
      source: LiveSource;
      refreshMinutes?: number;
      chart?: "bar" | "line";
      /** Column names for the labels and the values; left out = picked from the result. */
      x?: string;
      y?: string;
    })
  | (Base & { type: "button"; label: string; action: LiveAction })
  | (Base & { type: "form"; fields: LiveField[]; submitLabel: string; target: FormTarget });

export interface LiveDoc {
  version: 1;
  blocks: LiveBlock[];
}

export type LiveBlockType = LiveBlock["type"];
export const READ_BLOCKS: LiveBlockType[] = ["table", "chart"];
export const isReadBlock = (b: LiveBlock) => b.type === "table" || b.type === "chart";

export class LiveDocError extends Error {}

const str = (v: unknown, max: number, what: string, required = true): string | undefined => {
  if (v === undefined || v === null || v === "") {
    if (required) throw new LiveDocError(`${what} is missing`);
    return undefined;
  }
  if (typeof v !== "string") throw new LiveDocError(`${what} must be text`);
  const t = v.trim();
  if (required && !t) throw new LiveDocError(`${what} is missing`);
  if (t.length > max) throw new LiveDocError(`${what} is longer than ${max} characters`);
  return t || undefined;
};

const ident = (v: unknown, what: string): string => {
  const s = str(v, 80, what) as string;
  if (!UUIDISH.test(s)) throw new LiveDocError(`${what} is not a valid id`);
  return s;
};

function source(raw: unknown, where: string): LiveSource {
  const s = (raw ?? {}) as Record<string, unknown>;
  if (typeof raw !== "object" || raw === null) throw new LiveDocError(`${where}: say where its data comes from`);
  if (s.kind === "question") return { kind: "question", questionId: ident(s.questionId, `${where}: questionId`) };
  if (s.kind === "sql") {
    return {
      kind: "sql",
      sourceId: ident(s.sourceId, `${where}: sourceId`),
      sql: str(s.sql, 8000, `${where}: sql`) as string,
    };
  }
  if (s.kind === "connector") {
    const tool = str(s.tool, 150, `${where}: tool`) as string;
    if (!TOOL.test(tool)) throw new LiveDocError(`${where}: tool must look like "connector__tool"`);
    const args = s.args ?? {};
    if (typeof args !== "object" || Array.isArray(args) || args === null)
      throw new LiveDocError(`${where}: args must be an object`);
    if (JSON.stringify(args).length > 4000) throw new LiveDocError(`${where}: args are too large`);
    return { kind: "connector", tool, args: args as Record<string, unknown> };
  }
  throw new LiveDocError(`${where}: the data source must be a saved question, a query or a connector`);
}

function refresh(v: unknown, where: string): number | undefined {
  if (v === undefined || v === null || v === 0) return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 5 || n > 1440)
    throw new LiveDocError(`${where}: refresh every 5 to 1,440 minutes, or leave it out`);
  return n;
}

function field(raw: unknown, where: string): LiveField {
  const f = (raw ?? {}) as Record<string, unknown>;
  const name = str(f.name, 40, `${where}: field name`) as string;
  if (!FIELD.test(name)) throw new LiveDocError(`${where}: field name "${name}" may use letters, digits and _ only`);
  const type = (f.type ?? "text") as LiveField["type"];
  if (!["text", "number", "date", "email", "textarea", "select"].includes(type))
    throw new LiveDocError(`${where}: field type ${String(type)} is not offered`);
  const out: LiveField = {
    name,
    label: str(f.label, 80, `${where}: label`, false) ?? name,
    type,
    required: f.required === true,
  };
  if (type === "select") {
    if (!Array.isArray(f.options) || f.options.length === 0 || f.options.length > 30)
      throw new LiveDocError(`${where}: a choice field needs 1 to 30 options`);
    out.options = f.options.map((o, i) => str(o, 80, `${where}: option ${i + 1}`) as string);
  }
  return out;
}

function block(raw: unknown, i: number): LiveBlock {
  if (typeof raw !== "object" || raw === null) throw new LiveDocError(`Block ${i + 1} is not an object`);
  const b = raw as Record<string, unknown>;
  const id = str(b.id ?? `b${i + 1}`, 40, `Block ${i + 1}: id`) as string;
  if (!ID.test(id)) throw new LiveDocError(`Block ${i + 1}: id may use a-z, 0-9, _ and - only`);
  const where = `Block "${id}"`;
  const title = str(b.title, 120, `${where}: title`, false);
  const runAsOwner = b.runAsOwner === true ? true : undefined;
  const common = { id, ...(title ? { title } : {}), ...(runAsOwner ? { runAsOwner } : {}) };
  switch (b.type) {
    case "text":
      return { id, type: "text", text: str(b.text, 20_000, `${where}: text`) as string };
    case "table": {
      const max = b.maxRows === undefined ? 200 : Number(b.maxRows);
      if (!Number.isInteger(max) || max < 1 || max > 1000) throw new LiveDocError(`${where}: show 1 to 1,000 rows`);
      const r = refresh(b.refreshMinutes, where);
      return {
        ...common,
        type: "table",
        source: source(b.source, where),
        maxRows: max,
        ...(r ? { refreshMinutes: r } : {}),
      };
    }
    case "chart": {
      if (b.chart !== undefined && b.chart !== "bar" && b.chart !== "line")
        throw new LiveDocError(`${where}: a chart is "bar" or "line"`);
      const r = refresh(b.refreshMinutes, where);
      const x = str(b.x, 80, `${where}: x`, false);
      const y = str(b.y, 80, `${where}: y`, false);
      return {
        ...common,
        type: "chart",
        source: source(b.source, where),
        ...(b.chart ? { chart: b.chart as "bar" | "line" } : {}),
        ...(x ? { x } : {}),
        ...(y ? { y } : {}),
        ...(r ? { refreshMinutes: r } : {}),
      };
    }
    case "button": {
      const a = (b.action ?? {}) as Record<string, unknown>;
      let action: LiveAction;
      if (a.kind === "routine") action = { kind: "routine", routineId: ident(a.routineId, `${where}: routineId`) };
      else if (a.kind === "ask_bot")
        action = {
          kind: "ask_bot",
          botId: ident(a.botId, `${where}: botId`),
          prompt: str(a.prompt, 4000, `${where}: prompt`) as string,
        };
      else throw new LiveDocError(`${where}: a button runs a routine or asks a bot`);
      return { ...common, type: "button", label: str(b.label, 60, `${where}: label`) as string, action };
    }
    case "form": {
      if (!Array.isArray(b.fields) || b.fields.length === 0 || b.fields.length > LIVE_MAX_FIELDS)
        throw new LiveDocError(`${where}: a form has 1 to ${LIVE_MAX_FIELDS} fields`);
      const fields = b.fields.map((f, k) => field(f, `${where}, field ${k + 1}`));
      if (new Set(fields.map((f) => f.name.toLowerCase())).size !== fields.length)
        throw new LiveDocError(`${where}: two fields have the same name`);
      const t = (b.target ?? {}) as Record<string, unknown>;
      let target: FormTarget;
      if (t.kind === "data_table")
        target = {
          kind: "data_table",
          sourceId: ident(t.sourceId, `${where}: sourceId`),
          table: str(t.table, 120, `${where}: table`) as string,
        };
      else if (t.kind === "routine") target = { kind: "routine", routineId: ident(t.routineId, `${where}: routineId`) };
      else throw new LiveDocError(`${where}: a form adds a row to a Data table or runs a routine`);
      return {
        ...common,
        type: "form",
        fields,
        submitLabel: str(b.submitLabel, 40, `${where}: submitLabel`, false) ?? "Send",
        target,
      };
    }
    default:
      throw new LiveDocError(`${where}: type must be text, table, chart, button or form`);
  }
}

/** Check a block list (an object with `blocks`, an array of blocks, or that as JSON text). Throws LiveDocError. */
export function parseLiveDoc(raw: unknown): LiveDoc {
  let v = raw;
  if (typeof v === "string") {
    if (v.length > 200_000) throw new LiveDocError("The page is too large (200 KB)");
    try {
      v = JSON.parse(v);
    } catch {
      throw new LiveDocError("The blocks are not valid JSON");
    }
  }
  const list = Array.isArray(v) ? v : (v as { blocks?: unknown } | null)?.blocks;
  if (!Array.isArray(list) || list.length === 0) throw new LiveDocError("Give the page at least one block");
  if (list.length > LIVE_MAX_BLOCKS) throw new LiveDocError(`A page has at most ${LIVE_MAX_BLOCKS} blocks`);
  const blocks = list.map(block);
  const seen = new Set<string>();
  for (const b of blocks) {
    if (seen.has(b.id)) throw new LiveDocError(`Two blocks have the id "${b.id}"`);
    seen.add(b.id);
  }
  return { version: 1, blocks };
}

/** The same blocks with each one's "run as owner" switch set from `allowed` (block ids). */
export function withOwnerRuns(doc: LiveDoc, allowed: string[]): LiveDoc {
  const on = new Set(allowed);
  return {
    version: 1,
    blocks: doc.blocks.map((b) => {
      if (b.type === "text") return b;
      const { runAsOwner: _r, ...rest } = b;
      return (on.has(b.id) ? { ...rest, runAsOwner: true } : rest) as LiveBlock;
    }),
  };
}

/** The ids each block points at, to check they exist when a page is saved. */
export function liveRefs(doc: LiveDoc) {
  const out = {
    questions: new Set<string>(),
    sources: new Set<string>(),
    routines: new Set<string>(),
    bots: new Set<string>(),
    tools: new Set<string>(),
  };
  const src = (s: LiveSource) => {
    if (s.kind === "question") out.questions.add(s.questionId);
    else if (s.kind === "sql") out.sources.add(s.sourceId);
    else out.tools.add(s.tool);
  };
  for (const b of doc.blocks) {
    if (b.type === "table" || b.type === "chart") src(b.source);
    else if (b.type === "button") {
      if (b.action.kind === "routine") out.routines.add(b.action.routineId);
      else out.bots.add(b.action.botId);
    } else if (b.type === "form") {
      if (b.target.kind === "routine") out.routines.add(b.target.routineId);
      else out.sources.add(b.target.sourceId);
    }
  }
  return out;
}

/**
 * Check what a form sent against its fields: required ones filled, numbers numbers, dates YYYY-MM-DD, choices from
 * the list, text at most 2,000 characters. Returns the clean values (field name -> string | number | null).
 */
export function checkFormValues(
  fields: LiveField[],
  raw: unknown,
): { ok: true; values: Record<string, string | number | null> } | { ok: false; error: string } {
  const v = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const out: Record<string, string | number | null> = {};
  for (const f of fields) {
    const x = v[f.name];
    const s = x === undefined || x === null ? "" : String(x).trim();
    if (!s) {
      if (f.required) return { ok: false, error: `Fill in ${f.label}` };
      out[f.name] = null;
      continue;
    }
    if (s.length > 2000) return { ok: false, error: `${f.label} is too long` };
    if (f.type === "number") {
      const n = Number(s);
      if (!Number.isFinite(n)) return { ok: false, error: `${f.label} must be a number` };
      out[f.name] = n;
    } else if (f.type === "date") {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(s)))
        return { ok: false, error: `${f.label} must be a date` };
      out[f.name] = s;
    } else if (f.type === "email") {
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s)) return { ok: false, error: `${f.label} must be an email address` };
      out[f.name] = s;
    } else if (f.type === "select") {
      if (!f.options?.includes(s)) return { ok: false, error: `Pick one of the choices for ${f.label}` };
      out[f.name] = s;
    } else out[f.name] = s;
  }
  return { ok: true, values: out };
}
