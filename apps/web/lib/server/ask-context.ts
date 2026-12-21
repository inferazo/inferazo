/**
 * What every Ask answer is told besides the question: the current date and time, in the person's time zone (their
 * browser's) or else the workspace's. Models do not know today's date: without this, the trial answered "What is
 * today's date?" with a guess from its training data (QA, 18 Dec 2026).
 */
import { describeInstant, isValidTimeZone } from "@inferazo/bots/cron";
import type { ChatMessage } from "@inferazo/models";

/** The zone to state: the person's browser zone when valid, else the workspace's, else UTC. */
export function askTimeZone(personal: string | null | undefined, workspace: string | null | undefined): string {
  if (personal && isValidTimeZone(personal)) return personal;
  if (workspace && isValidTimeZone(workspace)) return workspace;
  return "UTC";
}

/** "Current date and time: Friday 18 Dec 2026, 14:05 (Africa/Nairobi). ..." */
export function askContextLine(now: Date, timeZone: string): string {
  return (
    `Current date and time: ${describeInstant(now, timeZone)}. ` +
    'Use it for "today", "now", "this week", "latest" and for how old information is; never guess the date.'
  );
}

/** The context line ends the system message (or is the system message when there is none). */
export function withAskContext(messages: ChatMessage[], line: string): ChatMessage[] {
  const i = messages.findIndex((m) => m.role === "system");
  if (i < 0) return [{ role: "system", content: line }, ...messages];
  return messages.map((m, j) => (j === i ? { ...m, content: `${String(m.content)}\n\n${line}` } : m));
}
