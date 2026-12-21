/** A saved question's result as a report page (markdown): the question, the table, the query and when it ran. */
import type { QueryResult } from "./types";

export const REPORT_MAX_ROWS = 200;

const md = (v: unknown) =>
  v === null || v === undefined ? "" : String(v).replace(/\|/g, "\\|").replace(/\r?\n/g, " ").slice(0, 300);

export function resultMarkdown(o: {
  question: string;
  sourceName: string;
  sql: string;
  result: Pick<QueryResult, "columns" | "rows" | "truncated">;
  ranAt: Date;
}): string {
  const { columns, rows } = o.result;
  const shown = rows.slice(0, REPORT_MAX_ROWS);
  const out = [`**Question:** ${o.question.replace(/\s+/g, " ").trim()}`, ""];
  if (columns.length === 0 || rows.length === 0) out.push("_No rows matched._", "");
  else {
    out.push(`| ${columns.map(md).join(" | ")} |`, `|${columns.map(() => "---").join("|")}|`);
    for (const r of shown) out.push(`| ${r.map(md).join(" | ")} |`);
    out.push("");
    if (rows.length > shown.length || o.result.truncated)
      out.push(`_Showing the first ${shown.length.toLocaleString("en")} rows._`, "");
  }
  out.push(
    `From **${o.sourceName}** on ${o.ranAt.toISOString().slice(0, 16).replace("T", " ")} UTC, with this query:`,
    "",
    "```sql",
    o.sql,
    "```",
  );
  return out.join("\n");
}
