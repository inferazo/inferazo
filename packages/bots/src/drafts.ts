/**
 * Draft cards for outbound actions. When a bot's email, message, calendar event, pull request or form waits for a
 * person, the card shows its fields (editable) and says in plain words what Send will do. Edits are checked here:
 * only the card's own fields can change, recipients must be addresses, and the action then runs with the person's
 * version (the bot is told what was sent).
 *
 * Pure (no database, no Node built-ins): the web app's client components import it as @inferazo/bots/drafts.
 */

export type DraftKind = "email" | "message" | "event" | "pr" | "form";

export interface DraftField {
  /** The tool argument this field edits. */
  key: string;
  label: string;
  value: string;
  /** Long text (a body). */
  multiline?: boolean;
  /** A list of addresses, written comma-separated on the card. */
  list?: boolean;
  /** Shown, not editable (the mailbox an email is sent from). */
  readOnly?: boolean;
}

export interface Draft {
  kind: DraftKind;
  /** "Email", "Message", ... for the card's heading. */
  title: string;
  fields: DraftField[];
  /** What Send does, in plain words. */
  what: string;
}

export class DraftEditError extends Error {}

const ADDRESS = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;
const MAX_TEXT = 20_000;

const pick = (args: Record<string, unknown>, keys: string[]) => keys.find((k) => k in args);
const asText = (v: unknown): string =>
  v === undefined || v === null
    ? ""
    : Array.isArray(v)
      ? v
          .map((x) => (typeof x === "object" && x ? String((x as any).email ?? JSON.stringify(x)) : String(x)))
          .join(", ")
      : typeof v === "object"
        ? JSON.stringify(v)
        : String(v);
const action = (tool: string) => (tool.includes(".") ? tool.slice(tool.indexOf(".") + 1) : tool).toLowerCase();
const app = (tool: string) => (tool.includes(".") ? tool.slice(0, tool.indexOf(".")) : "");
const quote = (s: string) => `“${s.length > 80 ? `${s.slice(0, 77)}…` : s}”`;
const listWords = (s: string) => {
  const xs = s
    .split(/[,;]/)
    .map((x) => x.trim())
    .filter(Boolean);
  return xs.length <= 3 ? xs.join(", ") : `${xs.slice(0, 3).join(", ")} and ${xs.length - 3} more`;
};

function field(args: Record<string, unknown>, key: string | undefined, label: string, more: Partial<DraftField> = {}) {
  return key ? [{ key, label, value: asText(args[key]), ...more }] : [];
}

/** The draft card for a waiting action, or null when it isn't an outbound action we show as a card. */
export function draftOf(tool: string, effect: string, args: Record<string, unknown>): Draft | null {
  if (effect === "read" || !args || typeof args !== "object") return null;
  const a = action(tool);
  const where = app(tool);
  const toK = pick(args, ["to", "recipients", "recipient"]);
  const subjectK = pick(args, ["subject"]);
  const bodyK = pick(args, ["body", "text", "message", "content"]);
  const channelK = pick(args, ["channel", "channelName", "channel_name", "channel_id", "room", "conversation"]);
  const startK = pick(args, ["start", "startTime", "start_time", "date", "when"]);

  if (/pull_?request|(^|_)pr($|_)/.test(a)) {
    const titleK = pick(args, ["title", "subject"]);
    const fields = [
      ...field(args, titleK, "Title"),
      ...field(args, pick(args, ["head", "branch", "from"]), "From branch"),
      ...field(args, pick(args, ["base", "into", "target"]), "Into"),
      ...field(args, pick(args, ["body", "description"]), "Description", { multiline: true }),
    ];
    const t = titleK ? asText(args[titleK]) : "";
    return {
      kind: "pr",
      title: "Pull request",
      fields,
      what: `Opens a pull request${t ? ` ${quote(t)}` : ""}${where ? ` in ${where}` : ""}.`,
    };
  }

  if (startK && (/event|meeting|calendar|invite/.test(a) || pick(args, ["attendees"]))) {
    const titleK = pick(args, ["subject", "title", "summary", "name"]);
    const endK = pick(args, ["end", "endTime", "end_time"]);
    const attK = pick(args, ["attendees", "invitees", "participants"]);
    const fields = [
      ...field(args, titleK, "Title"),
      ...field(args, startK, "Starts"),
      ...field(args, endK, "Ends"),
      ...field(args, attK, "Attendees", { list: true }),
      ...field(args, pick(args, ["location"]), "Where"),
      ...field(args, pick(args, ["body", "description"]), "Description", { multiline: true }),
    ];
    const t = titleK ? asText(args[titleK]) : "an event";
    const who = attK ? asText(args[attK]) : "";
    return {
      kind: "event",
      title: "Calendar event",
      fields,
      what: `Creates ${titleK ? quote(t) : t} on ${asText(args[startK])}${who ? ` and sends invitations to ${listWords(who)}` : ""}${where ? ` (${where})` : ""}.`,
    };
  }

  if (toK && (subjectK || /mail|send|reply|forward/.test(a))) {
    const ccK = pick(args, ["cc"]);
    const fields: DraftField[] = [
      ...(where ? [{ key: "", label: "From", value: `the ${where} mailbox`, readOnly: true }] : []),
      ...field(args, toK, "To", { list: true }),
      ...(ccK ? field(args, ccK, "Cc", { list: true }) : []),
      ...field(args, subjectK, "Subject"),
      ...field(args, bodyK, "Message", { multiline: true }),
    ];
    const to = asText(args[toK]);
    const cc = ccK ? asText(args[ccK]) : "";
    const subject = subjectK ? asText(args[subjectK]) : "";
    return {
      kind: "email",
      title: "Email",
      fields,
      what: `Sends an email${where ? ` from the ${where} mailbox` : ""} to ${listWords(to) || "nobody yet"}${cc ? `, copying ${listWords(cc)}` : ""}${subject ? `, subject ${quote(subject)}` : ""}.`,
    };
  }

  if (channelK && bodyK) {
    const ch = asText(args[channelK]);
    return {
      kind: "message",
      title: "Message",
      fields: [...field(args, channelK, "Channel"), ...field(args, bodyK, "Text", { multiline: true })],
      what: `Posts a message in ${ch.startsWith("#") || /^[A-Z0-9]{8,}$/.test(ch) ? ch : `#${ch}`}${where ? ` (${where})` : ""}.`,
    };
  }

  if (effect === "submit" || /submit|form/.test(a)) {
    const fields = Object.entries(args)
      .filter(([, v]) => typeof v === "string" || typeof v === "number")
      .slice(0, 12)
      .map(([k, v]) => ({
        key: k,
        label: k.replace(/[_-]+/g, " ").replace(/^./, (c) => c.toUpperCase()),
        value: String(v),
        multiline: String(v).length > 80,
      }));
    const site = pick(args, ["url", "site", "page"]);
    return {
      kind: "form",
      title: "Form",
      fields,
      what: `Submits a form${site ? ` on ${asText(args[site])}` : where ? ` in ${where}` : ""} with ${fields.length} filled-in field${fields.length === 1 ? "" : "s"}.`,
    };
  }
  return null;
}

/**
 * The person's edits merged over the bot's arguments. Only the card's editable fields may change; lists become
 * arrays again when the bot sent an array; addresses are checked. Returns the new arguments and which keys changed.
 */
export function applyDraftEdits(
  tool: string,
  effect: string,
  args: Record<string, unknown>,
  edits: Record<string, unknown>,
): { args: Record<string, unknown>; changed: string[] } {
  const draft = draftOf(tool, effect, args);
  if (!draft) throw new DraftEditError("This action can't be edited, only approved or turned down");
  const out: Record<string, unknown> = { ...args };
  const changed: string[] = [];
  for (const [key, raw] of Object.entries(edits ?? {})) {
    const f = draft.fields.find((x) => x.key === key && !x.readOnly);
    if (!f) throw new DraftEditError(`${key} can't be changed on this card`);
    if (typeof raw !== "string") throw new DraftEditError(`${f.label} must be text`);
    if (raw.length > MAX_TEXT) throw new DraftEditError(`${f.label} is too long`);
    if (raw === f.value) continue;
    let v: unknown = raw;
    if (f.list) {
      const xs = raw
        .split(/[,;\n]/)
        .map((x) => x.trim())
        .filter(Boolean);
      if (f.label !== "Attendees" || xs.some((x) => x.includes("@"))) {
        const bad = xs.find((x) => !ADDRESS.test(x));
        if (bad) throw new DraftEditError(`${f.label}: ${bad} is not an email address`);
      }
      if (f.label === "To" && xs.length === 0) throw new DraftEditError("Give at least one recipient");
      if (xs.length > 50) throw new DraftEditError(`${f.label}: at most 50`);
      v = Array.isArray(args[key]) ? xs : xs.join(", ");
    } else if (typeof args[key] === "number") {
      const n = Number(raw);
      if (!Number.isFinite(n)) throw new DraftEditError(`${f.label} must be a number`);
      v = n;
    }
    out[key] = v;
    changed.push(key);
  }
  return { args: out, changed };
}

/** What the bot is told after Send when a person changed the draft: their version, field by field. */
export function personsVersion(
  tool: string,
  effect: string,
  edited: Record<string, unknown>,
  changed: string[],
): string {
  const d = draftOf(tool, effect, edited);
  const lines = (d?.fields ?? [])
    .filter((f) => changed.includes(f.key))
    .map((f) => `${f.label}: ${f.value.length > 1500 ? `${f.value.slice(0, 1500)}…` : f.value}`);
  return `A person edited it before sending (${changed.join(", ")}). What was sent:\n${lines.join("\n")}`;
}
