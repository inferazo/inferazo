/**
 * Tracked changes for Docs ("edit by asking", and a bot's docs.suggest_edit): the proposed Markdown is compared with
 * the doc block by block (a heading, a paragraph, a whole list or table), and each run of changed blocks becomes one
 * change the person accepts or rejects. Nothing is applied until they choose.
 */
import { parseMarkdown } from "./office";

export interface DocChange {
  /** Stable within one suggestion: 0, 1, 2 ... */
  id: number;
  /** Index of the first base block this change replaces (or inserts before). */
  at: number;
  before: string[];
  after: string[];
}

/** Top-level Markdown blocks, each as its own source text. */
export function splitBlocks(md: string): string[] {
  const root = parseMarkdown(md);
  const out: string[] = [];
  for (const n of root.children) {
    const s = n.position?.start.offset;
    const e = n.position?.end.offset;
    if (s == null || e == null) continue;
    const text = md.slice(s, e).trim();
    if (text) out.push(text);
  }
  return out;
}

const norm = (s: string) => s.replace(/\s+/g, " ").trim();

/** Changed runs between two block lists (longest common subsequence on whitespace-normalised blocks). */
export function diffBlocks(base: string[], next: string[]): DocChange[] {
  const n = base.length;
  const m = next.length;
  const a = base.map(norm);
  const b = next.map(norm);
  // lcs[i][j] = LCS length of a[i..] and b[j..]
  const lcs = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
  const out: DocChange[] = [];
  let i = 0;
  let j = 0;
  let cur: DocChange | null = null;
  const flush = () => {
    if (cur && (cur.before.length || cur.after.length)) out.push(cur);
    cur = null;
  };
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) {
      flush();
      i++;
      j++;
    } else if (j < m && (i >= n || lcs[i]![j + 1]! >= lcs[i + 1]![j]!)) {
      cur ??= { id: out.length, at: i, before: [], after: [] };
      cur.after.push(next[j]!);
      j++;
    } else {
      cur ??= { id: out.length, at: i, before: [], after: [] };
      cur.before.push(base[i]!);
      i++;
    }
  }
  flush();
  return out.map((c, k) => ({ ...c, id: k }));
}

/** The base blocks with the accepted changes applied, joined back into Markdown. */
export function applyChanges(base: string[], changes: DocChange[], accepted: Set<number>): string {
  const out: string[] = [];
  const byAt = new Map<number, DocChange[]>();
  for (const c of changes) byAt.set(c.at, [...(byAt.get(c.at) ?? []), c]);
  let i = 0;
  while (i <= base.length) {
    let skip = 0;
    for (const c of byAt.get(i) ?? []) {
      if (accepted.has(c.id)) {
        out.push(...c.after);
        skip = Math.max(skip, c.before.length);
      }
    }
    if (skip) {
      i += skip;
      continue;
    }
    if (i < base.length) out.push(base[i]!);
    i++;
  }
  return `${out.join("\n\n")}\n`;
}
