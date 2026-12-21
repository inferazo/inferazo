/**
 * Which simple chart fits a result (Ask → Data): the first text or date column as the labels and the first numeric
 * column after it as the values. Dates and years in order draw a line, anything else bars. No chart for one row, for
 * more than 60 rows, or when no column is numeric. Pure (used by the page and by tests).
 */
export type ChartCell = string | number | boolean | null;

export interface ChartSpec {
  type: "bar" | "line";
  /** Column index of the labels. */
  x: number;
  /** Column index of the values. */
  y: number;
}

const DATEISH = /^\d{4}(-\d{2}(-\d{2})?)?([ T]\d{2}:\d{2}(:\d{2})?.*)?$/;

export function pickChart(columns: string[], rows: ChartCell[][]): ChartSpec | null {
  if (rows.length < 2 || rows.length > 60 || columns.length < 2) return null;
  const numeric = (c: number) =>
    rows.some((r) => typeof r[c] === "number") && rows.every((r) => r[c] === null || typeof r[c] === "number");
  const x = columns.findIndex((_, c) => !numeric(c) || /^(year|month|day|week|quarter)$/i.test(columns[c] ?? ""));
  const labels = x === -1 ? 0 : x;
  const y = columns.findIndex((_, c) => c !== labels && numeric(c));
  if (y === -1) return null;
  const timeLike =
    /^(year|month|day|date|week|quarter)$/i.test(columns[labels] ?? "") ||
    rows.every((r) => typeof r[labels] === "string" && DATEISH.test(r[labels] as string));
  return { type: timeLike && rows.length > 2 ? "line" : "bar", x: labels, y };
}
