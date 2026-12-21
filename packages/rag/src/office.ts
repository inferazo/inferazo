/**
 * Office files from a structured spec (Docs). The model writes a JSON spec, never code; it is checked and capped here,
 * then rendered by services/parser (POST /render: python-docx, openpyxl, python-pptx, ReportLab; app/render.py checks
 * it again). In-app Docs are Markdown; markdownToSpec turns one into the same document spec for export.
 */
import type { Nodes, Root, RootContent, Table } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import { chunkPages } from "./chunk";
import type { TenantVectorStore } from "./store";

export const OFFICE_FORMATS = ["docx", "xlsx", "pptx", "pdf", "md"] as const;
export type OfficeFormat = (typeof OFFICE_FORMATS)[number];
export type SpecKind = "document" | "sheet" | "slides";

export const FORMAT_KIND: Record<OfficeFormat, SpecKind> = {
  docx: "document",
  pdf: "document",
  md: "document",
  xlsx: "sheet",
  pptx: "slides",
};
export const FORMAT_LABEL: Record<OfficeFormat, string> = {
  docx: "Word",
  xlsx: "Excel",
  pptx: "PowerPoint",
  pdf: "PDF",
  md: "Markdown",
};
export const FORMAT_MIME: Record<OfficeFormat, string> = {
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  pdf: "application/pdf",
  md: "text/markdown; charset=utf-8",
};

export const isOfficeFormat = (v: unknown): v is OfficeFormat =>
  typeof v === "string" && (OFFICE_FORMATS as readonly string[]).includes(v);

export type Block =
  | { type: "heading"; level: 1 | 2 | 3; text: string }
  | { type: "paragraph" | "quote" | "code"; text: string }
  | { type: "bullets" | "numbered"; items: string[] }
  | { type: "table"; header: string[]; rows: string[][] }
  | { type: "page_break" | "rule" };

export interface DocumentSpec {
  title: string;
  subtitle?: string;
  blocks: Block[];
}
export type Cell = string | number | boolean | null;
export interface SheetSpec {
  title: string;
  sheets: { name: string; columns: string[]; rows: Cell[][] }[];
}
export interface SlidesSpec {
  title: string;
  subtitle?: string;
  slides: { title: string; bullets: string[]; notes?: string; table?: { header: string[]; rows: string[][] } }[];
}
export type OfficeSpec = DocumentSpec | SheetSpec | SlidesSpec;

/** The workspace's look for files (Settings → Brand). logo: base64 PNG or JPEG, at most 512 kB. */
export interface Brand {
  name: string;
  color: string;
  accent: string;
  font: string;
  logo?: string | null;
}
export const DEFAULT_BRAND: Brand = { name: "", color: "#1F3A5F", accent: "#2F80ED", font: "Calibri" };
export const BRAND_FONTS = ["Calibri", "Arial", "Helvetica", "Verdana", "Georgia", "Times New Roman", "Garamond"];

export class SpecError extends Error {}

const LIMITS = { blocks: 800, text: 20_000, items: 200, cols: 50, rows: 5000, sheets: 20, slides: 100 };
const str = (v: unknown, cap: number = LIMITS.text) =>
  v == null
    ? ""
    : (typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : "").slice(0, cap);
const arr = (v: unknown, cap: number): unknown[] => (Array.isArray(v) ? v.slice(0, cap) : []);
const strs = (v: unknown, cap: number, len: number) =>
  arr(v, cap)
    .filter((x) => typeof x === "string" || typeof x === "number")
    .map((x) => str(x, len));

function cleanDocument(s: Record<string, unknown>): DocumentSpec {
  const blocks: Block[] = [];
  for (const raw of arr(s.blocks, LIMITS.blocks)) {
    if (!raw || typeof raw !== "object") continue;
    const b = raw as Record<string, unknown>;
    const t = b.type;
    if (t === "heading") {
      const level = b.level === 1 || b.level === 2 || b.level === 3 ? b.level : 2;
      blocks.push({ type: "heading", level, text: str(b.text, 300) });
    } else if (t === "paragraph" || t === "quote" || t === "code") blocks.push({ type: t, text: str(b.text) });
    else if (t === "bullets" || t === "numbered") blocks.push({ type: t, items: strs(b.items, LIMITS.items, 2000) });
    else if (t === "table") {
      const header = strs(b.header, LIMITS.cols, 200);
      const rows = arr(b.rows, LIMITS.rows).map((r) => strs(r, header.length || LIMITS.cols, 2000));
      if (header.length || rows.length) blocks.push({ type: "table", header, rows });
    } else if (t === "page_break" || t === "rule") blocks.push({ type: t });
  }
  return { title: str(s.title, 200) || "Document", subtitle: str(s.subtitle, 300), blocks };
}

function cleanSheet(s: Record<string, unknown>): SheetSpec {
  const sheets = arr(s.sheets, LIMITS.sheets)
    .filter((x): x is Record<string, unknown> => !!x && typeof x === "object")
    .map((sh, i) => ({
      name:
        str(sh.name, 31)
          .replace(/[[\]:*?/\\]/g, " ")
          .trim() || `Sheet${i + 1}`,
      columns: strs(sh.columns, LIMITS.cols, 200),
      rows: arr(sh.rows, LIMITS.rows).map((r) =>
        arr(r, LIMITS.cols).map(
          (c): Cell =>
            c === null || typeof c === "number" || typeof c === "boolean"
              ? Number.isFinite(c) || typeof c !== "number"
                ? c
                : null
              : str(c, 2000),
        ),
      ),
    }));
  return {
    title: str(s.title, 200) || "Spreadsheet",
    sheets: sheets.length ? sheets : [{ name: "Sheet1", columns: [], rows: [] }],
  };
}

function cleanSlides(s: Record<string, unknown>): SlidesSpec {
  const slides = arr(s.slides, LIMITS.slides)
    .filter((x): x is Record<string, unknown> => !!x && typeof x === "object")
    .map((sl) => {
      const t = sl.table && typeof sl.table === "object" ? (sl.table as Record<string, unknown>) : null;
      const header = t ? strs(t.header, 12, 200) : [];
      return {
        title: str(sl.title, 200),
        bullets: strs(sl.bullets, 20, 500),
        notes: str(sl.notes, 5000),
        ...(t ? { table: { header, rows: arr(t.rows, 30).map((r) => strs(r, header.length || 12, 500)) } } : {}),
      };
    });
  return { title: str(s.title, 200) || "Presentation", subtitle: str(s.subtitle, 300), slides };
}

/** The spec as the renderer will see it: unknown parts dropped, lists and text capped. */
export function cleanSpec(format: OfficeFormat, raw: unknown): OfficeSpec {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new SpecError("The spec must be a JSON object");
  const s = raw as Record<string, unknown>;
  const kind = FORMAT_KIND[format];
  const out = kind === "document" ? cleanDocument(s) : kind === "sheet" ? cleanSheet(s) : cleanSlides(s);
  const empty =
    kind === "document"
      ? (out as DocumentSpec).blocks.length === 0
      : kind === "sheet"
        ? (out as SheetSpec).sheets.every((x) => !x.rows.length && !x.columns.length)
        : (out as SlidesSpec).slides.length === 0;
  if (empty)
    throw new SpecError(
      kind === "document"
        ? "The spec has no blocks"
        : kind === "sheet"
          ? "The spec has no rows"
          : "The spec has no slides",
    );
  return out;
}

/** What the model is told a spec looks like (bots' docs.create_file and Docs → Create with AI). */
export const SPEC_GUIDE: Record<SpecKind, string> = {
  document:
    '{"title": "...", "subtitle": "...", "blocks": [{"type": "heading", "level": 1, "text": "..."}, {"type": "paragraph", "text": "Use **bold** and *italic*"}, {"type": "bullets", "items": ["..."]}, {"type": "numbered", "items": ["..."]}, {"type": "table", "header": ["..."], "rows": [["..."]]}, {"type": "quote", "text": "..."}, {"type": "page_break"}]}',
  sheet:
    '{"title": "...", "sheets": [{"name": "Sheet1", "columns": ["Item", "Amount"], "rows": [["Rent", 1000], ["Total", "=SUM(B2:B2)"]]}]} (numbers as numbers; formulas only with SUM, AVERAGE, MIN, MAX, COUNT, COUNTA, ROUND, IF, ABS, SUMIF, COUNTIF, AVERAGEIF)',
  slides:
    '{"title": "...", "subtitle": "...", "slides": [{"title": "...", "bullets": ["..."], "notes": "speaker notes"}, {"title": "...", "table": {"header": ["..."], "rows": [["..."]]}}]}',
};

/** The first JSON object in a model's answer (it may wrap it in a code fence or a sentence). */
export function parseSpecJson(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  const body = fenced?.[1] ?? text;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) throw new SpecError("The model did not write a spec");
  try {
    return JSON.parse(body.slice(start, end + 1));
  } catch {
    throw new SpecError("The model's spec was not valid JSON");
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Markdown (in-app Docs) -> document spec

function inline(n: Nodes): string {
  switch (n.type) {
    case "text":
      return n.value;
    case "inlineCode":
      return `\`${n.value}\``;
    case "strong":
      return `**${n.children.map(inline).join("")}**`;
    case "emphasis":
      return `*${n.children.map(inline).join("")}*`;
    case "break":
      return "\n";
    case "link": {
      const label = n.children.map(inline).join("");
      return label && label !== n.url ? `${label} (${n.url})` : n.url;
    }
    case "image":
      return n.alt ?? "";
    case "html":
      return "";
    default:
      return "children" in n ? (n.children as Nodes[]).map(inline).join("") : "value" in n ? String(n.value) : "";
  }
}

function listItems(n: Extract<RootContent, { type: "list" }>, depth = 0): string[] {
  const out: string[] = [];
  for (const li of n.children) {
    const mark = li.checked === true ? "[x] " : li.checked === false ? "[ ] " : "";
    let parts: string[] = [];
    const flush = () => {
      if (parts.length) out.push(`${"  ".repeat(depth)}${mark}${parts.join(" ")}`);
      parts = [];
    };
    for (const c of li.children) {
      if (c.type === "list") {
        flush();
        out.push(...listItems(c, depth + 1));
      } else parts.push(inline(c));
    }
    flush();
  }
  return out;
}

function tableBlock(t: Table): Block {
  const rows = t.children.map((r) => r.children.map((c) => c.children.map(inline).join("")));
  return { type: "table", header: rows[0] ?? [], rows: rows.slice(1) };
}

function toBlocks(nodes: RootContent[]): Block[] {
  const out: Block[] = [];
  for (const n of nodes) {
    if (n.type === "heading") out.push({ type: "heading", level: Math.min(3, n.depth) as 1 | 2 | 3, text: inline(n) });
    else if (n.type === "paragraph") out.push({ type: "paragraph", text: inline(n) });
    else if (n.type === "list") out.push({ type: n.ordered ? "numbered" : "bullets", items: listItems(n) });
    else if (n.type === "table") out.push(tableBlock(n));
    else if (n.type === "blockquote") out.push({ type: "quote", text: n.children.map(inline).join("\n") });
    else if (n.type === "code") out.push({ type: "code", text: n.value });
    else if (n.type === "thematicBreak") out.push({ type: "rule" });
  }
  return out;
}

export function parseMarkdown(md: string): Root {
  return fromMarkdown(md, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
}

/** An in-app Doc as a document spec. A leading "# Title" equal to the doc's title is not repeated. */
export function markdownToSpec(title: string, md: string): DocumentSpec {
  const blocks = toBlocks(parseMarkdown(md).children);
  const first = blocks[0];
  if (first?.type === "heading" && first.level === 1 && first.text.trim() === title.trim()) blocks.shift();
  return { title: title || "Document", blocks: blocks.length ? blocks : [{ type: "paragraph", text: "" }] };
}

/** A document spec as Markdown (a bot's docs.create_doc with blocks, and plain-text search). */
export function specToMarkdown(spec: DocumentSpec): string {
  const out: string[] = [];
  for (const b of spec.blocks) {
    if (b.type === "heading") out.push(`${"#".repeat(b.level)} ${b.text}`);
    else if (b.type === "paragraph") out.push(b.text);
    else if (b.type === "quote")
      out.push(
        b.text
          .split("\n")
          .map((l) => `> ${l}`)
          .join("\n"),
      );
    else if (b.type === "code") out.push(`\`\`\`\n${b.text}\n\`\`\``);
    else if (b.type === "bullets") out.push(b.items.map((i) => `- ${i}`).join("\n"));
    else if (b.type === "numbered") out.push(b.items.map((i, n) => `${n + 1}. ${i}`).join("\n"));
    else if (b.type === "table") {
      const w = Math.max(b.header.length, ...b.rows.map((r) => r.length), 1);
      const cell = (c: string | undefined) => (c ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ");
      const line = (r: string[]) => `| ${Array.from({ length: w }, (_, i) => cell(r[i])).join(" | ")} |`;
      out.push([line(b.header), `|${" --- |".repeat(w)}`, ...b.rows.map(line)].join("\n"));
    } else out.push("---");
  }
  return `${out.join("\n\n")}\n`;
}

// ---------------------------------------------------------------------------------------------------------------
// Rendering and names

export function officeFilename(title: string, format: OfficeFormat): string {
  const base =
    title
      .replace(/[^\w.\- ()]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 120) || "document";
  return `${base}.${format}`;
}

/** services/parser POST /render. */
export async function renderOffice(
  parserUrl: string,
  format: OfficeFormat,
  spec: OfficeSpec,
  brand: Brand | null,
): Promise<Uint8Array> {
  const res = await fetch(`${parserUrl.replace(/\/+$/, "")}/render`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ format, spec, brand: brand ?? DEFAULT_BRAND }),
  });
  if (!res.ok) {
    let detail = "";
    try {
      detail = ((await res.json()) as { detail?: string }).detail ?? "";
    } catch {}
    throw new SpecError(detail || `The file service returned ${res.status}`);
  }
  return new Uint8Array(await res.arrayBuffer());
}

// ---------------------------------------------------------------------------------------------------------------
// Docs in the workspace knowledge (Ask and the bots' workspace documents tool cite them)

/**
 * Index a workspace-visible Doc: its old passages go first, then the new ones, under document_id = the doc's id and
 * filename = its title. Private docs are never indexed; searches are limited to the space's own and shared ids
 * (store.ts visibleDocumentIds).
 */
export async function indexDocText(
  store: Pick<TenantVectorStore, "upsert" | "deleteDocument">,
  embed: (texts: string[]) => Promise<number[][]>,
  tenantId: string,
  doc: { id: string; title: string; body: string },
): Promise<number> {
  await store.deleteDocument(tenantId, doc.id);
  const text = `${doc.title}\n\n${doc.body}`.trim();
  const chunks = chunkPages([{ page: null, text }]);
  if (!chunks.length) return 0;
  const vectors = await embed(chunks.map((c) => c.text));
  await store.upsert(
    tenantId,
    chunks.map((c, i) => ({
      id: crypto.randomUUID(),
      vector: vectors[i] ?? [],
      payload: { document_id: doc.id, filename: doc.title, page: null, chunk_index: c.index, text: c.text },
    })),
  );
  return chunks.length;
}
