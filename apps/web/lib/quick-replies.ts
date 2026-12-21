/**
 * Lettered quick replies. A bot ends a reply with a block of options, one per line, and the conversation shows them
 * as buttons; pressing one sends "B. <option>" as the person's next message.
 *
 *   <choices>
 *   A. Send it as it is
 *   B. Make it shorter
 *   </choices>
 *
 * Two to six options, lettered A, B, C… in order, each at most 80 characters. Anything else is left as plain text.
 */
export interface QuickReply {
  letter: string;
  text: string;
}

const BLOCK = /\n?<choices>\s*\n([\s\S]*?)\n?\s*<\/choices>\s*$/i;

export function splitQuickReplies(body: string): { body: string; choices: QuickReply[] } {
  const m = BLOCK.exec(body ?? "");
  if (!m) return { body, choices: [] };
  const lines = (m[1] ?? "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2 || lines.length > 6) return { body, choices: [] };
  const choices: QuickReply[] = [];
  for (const [i, line] of lines.entries()) {
    const c = /^([A-F])[.)]\s+(.{1,80})$/.exec(line);
    if (!c || c[1] !== String.fromCharCode(65 + i)) return { body, choices: [] };
    choices.push({ letter: c[1], text: c[2]!.trim() });
  }
  return { body: body.slice(0, m.index).trimEnd(), choices };
}

/** The message a pressed button sends. */
export const quickReplyMessage = (c: QuickReply) => `${c.letter}. ${c.text}`;

/** While a reply is still streaming, an unfinished block is hidden rather than shown as raw markup. */
export function hideOpenChoices(body: string): string {
  const i = body.lastIndexOf("<choices>");
  return i >= 0 && !/<\/choices>/i.test(body.slice(i)) ? body.slice(0, i).trimEnd() : body;
}
