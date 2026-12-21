import { type ReactNode, useState } from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";

/**
 * Renders a model answer as markdown (GFM: headings, bold, lists, tables), safely: raw HTML in the model's text is
 * dropped (skipHtml, no rehype-raw), react-markdown's default URL filter removes javascript: and other unsafe links,
 * and links open in a new tab with rel="noopener noreferrer". Citation markers [n] that match a cited source become
 * chips, also inside table cells, that call onCite(n). Fenced code blocks get a Copy button and a language label.
 */

interface MdNode {
  type: string;
  value?: string;
  url?: string;
  children?: MdNode[];
}

const CITE = /\[(\d{1,3})\]/g;
const CITE_HREF = /^#cite-(\d+)$/;

/** remark plugin: "[2]" in plain text becomes a link to #cite-2 when 2 is one of the cited sources. */
function remarkCitations(options: { known: number[] }) {
  const known = new Set(options.known);
  const walk = (node: MdNode) => {
    if (!node.children) return;
    // Links and code keep their text as written.
    if (node.type === "link" || node.type === "linkReference") return;
    const out: MdNode[] = [];
    for (const child of node.children) {
      if (child.type !== "text" || !child.value) {
        walk(child);
        out.push(child);
        continue;
      }
      let last = 0;
      for (const m of child.value.matchAll(CITE)) {
        const n = Number(m[1]);
        if (!known.has(n)) continue;
        const at = m.index ?? 0;
        if (at > last) out.push({ type: "text", value: child.value.slice(last, at) });
        out.push({ type: "link", url: `#cite-${n}`, children: [{ type: "text", value: String(n) }] });
        last = at + m[0].length;
      }
      if (last < child.value.length) out.push({ type: "text", value: child.value.slice(last) });
    }
    node.children = out;
  };
  return (tree: MdNode) => walk(tree);
}

/**
 * While an answer is still arriving, hold back a trailing table that has no |---| separator row yet (it would show
 * as a run of pipe text and then jump into a table) and a half-written last table row.
 */
export function stableMarkdown(text: string, streaming: boolean): string {
  if (!streaming) return text;
  const done = text.endsWith("\n");
  // Complete lines only; the last one is still growing unless its newline has arrived.
  const lines = text.split("\n");
  const complete = lines.slice(0, -1);
  const tail = lines[lines.length - 1] ?? "";
  let start = complete.length;
  while (start > 0 && /^\s*\|/.test(complete[start - 1] ?? "")) start--;
  const tableGrowing = start < complete.length || (!done && /^\s*\|/.test(tail));
  if (!tableGrowing) return text;
  const hasSeparator = complete.slice(start).some((l) => /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(l));
  if (!hasSeparator) return complete.slice(0, start).join("\n");
  // Rows show once complete: drop a half-written last row.
  return done ? text : complete.join("\n");
}

/**
 * Where in the file a source sits, after its name: " · p. 3" for paged documents. Spreadsheets (CSV, TSV, XLSX)
 * are parsed as one block of rows, so a page number would be meaningless there and is left out.
 */
export function sourceLocation(filename: string, page: number | null): string {
  if (!page || /\.(csv|tsv|xlsx?|ods)$/i.test(filename)) return "";
  return ` · p. ${page}`;
}

const NUMERIC = /^[-+−]?[$€£]?\s?\d[\d,.\s]*%?$/;

function textOf(node: unknown): string {
  const n = node as { type?: string; value?: string; children?: unknown[] } | undefined;
  if (!n) return "";
  if (n.type === "text") return n.value ?? "";
  return (n.children ?? []).map(textOf).join("");
}

/** Copies a code block's text; says "Copied" for two seconds, or "Select and copy" where the clipboard is blocked. */
export function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [state, setState] = useState<"" | "ok" | "fail">("");
  return (
    <button
      type="button"
      className="copy-btn"
      aria-label={`${label} code`}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setState("ok");
        } catch {
          setState("fail");
        }
        setTimeout(() => setState(""), 2000);
      }}
    >
      {state === "ok" ? "Copied" : state === "fail" ? "Select and copy" : label}
    </button>
  );
}

/** The language of a fenced block ("```python" → "python"), from the code element's class. */
export function codeLanguage(node: unknown): string {
  const code = (node as { children?: { properties?: { className?: unknown } }[] } | undefined)?.children?.[0];
  const cls = code?.properties?.className;
  const first = Array.isArray(cls) ? String(cls[0] ?? "") : String(cls ?? "");
  return first.startsWith("language-") ? first.slice("language-".length) : "";
}

export function AnswerMarkdown({
  text,
  citations = [],
  onCite,
  streaming = false,
}: {
  text: string;
  citations?: number[];
  onCite?: (n: number) => void;
  streaming?: boolean;
}) {
  const components: Components = {
    a: ({ href, children }) => {
      const cite = href ? CITE_HREF.exec(href) : null;
      if (cite) {
        const n = Number(cite[1]);
        return (
          <button type="button" className="cite-chip" aria-label={`Source ${n}`} onClick={() => onCite?.(n)}>
            {n}
          </button>
        );
      }
      return (
        <a href={href} target="_blank" rel="noopener noreferrer">
          {children}
        </a>
      );
    },
    pre: ({ node, children }) => {
      const lang = codeLanguage(node);
      return (
        <div className="md-code">
          <div className="md-code-bar">
            <span>{lang || "code"}</span>
            <CopyButton text={textOf(node).replace(/\n$/, "")} />
          </div>
          <pre>{children}</pre>
        </div>
      );
    },
    table: ({ children }) => (
      <div className="md-table">
        <table>{children}</table>
      </div>
    ),
    td: ({ node, children, style }) => (
      <td style={style} className={NUMERIC.test(textOf(node).trim()) ? "num" : undefined}>
        {children as ReactNode}
      </td>
    ),
  };
  return (
    <div className="md">
      <Markdown remarkPlugins={[remarkGfm, [remarkCitations, { known: citations }]]} skipHtml components={components}>
        {stableMarkdown(text, streaming)}
      </Markdown>
    </div>
  );
}
