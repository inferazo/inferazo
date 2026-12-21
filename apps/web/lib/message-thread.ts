/** Threads and links for room and conversation messages. Shared by both message views and their tests. */

/**
 * Messages in reading order with each thread's replies right under its first message. A reply whose first message is
 * not loaded (older than the window) stays where it is.
 */
export function threadOrder<T extends { id: string; replyTo?: string | null }>(msgs: T[]): T[] {
  const ids = new Set(msgs.map((m) => m.id));
  const replies = new Map<string, T[]>();
  for (const m of msgs)
    if (m.replyTo && ids.has(m.replyTo)) replies.set(m.replyTo, [...(replies.get(m.replyTo) ?? []), m]);
  const out: T[] = [];
  for (const m of msgs) {
    if (m.replyTo && ids.has(m.replyTo)) continue;
    out.push(m, ...(replies.get(m.id) ?? []));
  }
  return out;
}

/** The link to one message: the page it is on with ?m=<id>. */
export function messageLink(href: string, id: string): string {
  const u = new URL(href);
  u.search = "";
  u.hash = "";
  u.searchParams.set("m", id);
  return u.toString();
}
