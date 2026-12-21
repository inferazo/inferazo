"use client";
import { AnswerMarkdown } from "./answer-markdown";

export interface TableChart {
  label: string;
  series: string;
  rows: { name: string; value: number }[];
}

const num = (s: string) => {
  const t = s.replace(/[\s,$€£%]|KES|USD/gi, "").replace(/^\((.*)\)$/, "-$1");
  return /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : null;
};

/**
 * Charts for a report's markdown tables: a table with a text first column, 2 to 20 rows and a column of numbers gets
 * a bar chart of its first numeric column. Pure, so it is unit tested.
 */
export function chartsFromMarkdown(md: string): TableChart[] {
  const out: TableChart[] = [];
  const lines = md.split("\n");
  for (let i = 0; i < lines.length - 2; i++) {
    const head = lines[i]?.trim() ?? "";
    const sep = lines[i + 1]?.trim() ?? "";
    if (!head.startsWith("|") || !/^\|?\s*:?-{2,}/.test(sep)) continue;
    const cells = (l: string) =>
      l
        .trim()
        .replace(/^\||\|$/g, "")
        .split("|")
        .map((c) => c.replace(/[*_`]/g, "").trim());
    const cols = cells(head);
    const body: string[][] = [];
    let j = i + 2;
    while (j < lines.length && (lines[j] ?? "").trim().startsWith("|")) body.push(cells(lines[j++] as string));
    i = j;
    if (body.length < 2 || body.length > 20 || cols.length < 2) continue;
    const k = cols.findIndex((_, c) => c > 0 && body.every((r) => num(r[c] ?? "") !== null));
    if (k < 1) continue;
    out.push({
      label: cols[0] ?? "",
      series: cols[k] ?? "",
      rows: body.map((r) => ({ name: r[0] ?? "", value: num(r[k] ?? "") as number })),
    });
  }
  return out;
}

function Bars({ c }: { c: TableChart }) {
  const max = Math.max(...c.rows.map((r) => Math.abs(r.value)), 1);
  const h = 22;
  return (
    <figure className="report-chart">
      <figcaption>
        {c.series} by {c.label.toLowerCase() || "row"}
      </figcaption>
      <svg viewBox={`0 0 520 ${c.rows.length * h + 4}`} role="img" aria-label={`${c.series} by ${c.label}`}>
        {c.rows.map((r, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: rows are fixed for a render; names may repeat
          <g key={`${r.name}-${i}`} transform={`translate(0 ${i * h + 2})`}>
            <text x="0" y="15" fontSize="12">
              {r.name.slice(0, 22)}
            </text>
            <rect x="150" y="3" height="15" width={Math.max(1, (Math.abs(r.value) / max) * 300)} rx="2" />
            <text x={156 + (Math.abs(r.value) / max) * 300} y="15" fontSize="12">
              {r.value.toLocaleString()}
            </text>
          </g>
        ))}
      </svg>
    </figure>
  );
}

/** A report page: the markdown, charts for its tables, a print button. Used signed-in and on shared links. */
export function ReportView({ title, content }: { title: string; content: string }) {
  const charts = chartsFromMarkdown(content);
  return (
    <article className="report">
      <div className="report-tools no-print">
        <button type="button" className="btn g" onClick={() => window.print()}>
          Print or save as PDF
        </button>
      </div>
      <h1>{title}</h1>
      <AnswerMarkdown text={content} />
      {charts.length > 0 && (
        <section className="report-charts">
          {charts.map((c, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: one chart per table, in order
            <Bars key={`${c.series}-${i}`} c={c} />
          ))}
        </section>
      )}
    </article>
  );
}
