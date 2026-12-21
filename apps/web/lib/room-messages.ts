/** Chat-room message helpers shared by the room page and its tests. */

/** Mirrors the server's rule: admins delete any message, members only their own. */
export function canDelete(
  m: { authorType: string; authorId: string | null },
  me: { id: string; admin: boolean } | null,
) {
  if (!me) return false;
  return me.admin || (m.authorType === "user" && m.authorId === me.id);
}

/**
 * New and changed messages merged into the room: a changed message (a streaming reply, a placeholder made final)
 * keeps its place; new ones go at the end in seq order.
 */
export function mergeMessages<T extends { id: string; seq: number }>(cur: T[], incoming: T[]): T[] {
  const byId = new Map(incoming.map((m) => [m.id, m]));
  const out = cur.map((m) => byId.get(m.id) ?? m);
  const have = new Set(cur.map((m) => m.id));
  return [...out, ...incoming.filter((m) => !have.has(m.id)).sort((a, b) => a.seq - b.seq)];
}

/**
 * The room after a full refresh (the newest 100 messages): messages deleted by anyone drop out, changed ones are
 * updated in place, and older ones the refresh window doesn't cover are kept.
 */
export function reconcile<T extends { id: string; seq: number }>(cur: T[], fresh: T[]): T[] {
  const ids = new Set(fresh.map((m) => m.id));
  const oldest = fresh.length ? Math.min(...fresh.map((m) => m.seq)) : Number.POSITIVE_INFINITY;
  const kept = cur.filter((m) => ids.has(m.id) || (fresh.length > 0 && m.seq < oldest));
  return mergeMessages(kept, fresh);
}

/** The partial name after an "@" the caret is in ("hi @ki|" -> "ki"), or null when the caret is not in a mention. */
export function mentionQuery(text: string, caret = text.length): string | null {
  const before = text.slice(0, caret);
  const m = /(?:^|\s)@([\p{L}\p{N} ._-]{0,40})$/u.exec(before);
  if (!m) return null;
  const q = m[1] ?? "";
  // A finished mention followed by a space and more words is no longer being typed.
  return /\s\S*\s/.test(q) || q.endsWith("  ") ? null : q;
}

/** Bots whose name starts with (then contains) the partial name, case-insensitive. */
export function mentionMatches<T extends { name: string }>(q: string, bots: T[]): T[] {
  const s = q.trim().toLowerCase();
  const starts = bots.filter((b) => b.name.toLowerCase().startsWith(s));
  const has = bots.filter((b) => !starts.includes(b) && b.name.toLowerCase().includes(s));
  return [...starts, ...has];
}

/** Text with the "@partial" before the caret replaced by "@Name ", and where the caret goes after it. */
export function applyMention(text: string, caret: number, name: string): { text: string; caret: number } {
  const before = text.slice(0, caret);
  const at = before.lastIndexOf("@");
  if (at < 0) return { text, caret };
  const ins = `@${name} `;
  return { text: text.slice(0, at) + ins + text.slice(caret), caret: at + ins.length };
}
