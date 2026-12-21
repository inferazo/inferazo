/**
 * Shared terminal plumbing for sandboxes (Ask → Code workspaces, agent computers): splitting Docker's exec stream,
 * the event the server sends for terminal output, and keeping a log bounded. The browser half is ./react
 * (an xterm.js view with an optional command line). No Node-only imports here except Buffer in StreamDemux.
 */

/** Terminal output as servers send it to the page (in an SSE `data:` line or a websocket message). */
export type TerminalEvent = {
  type: "terminal";
  /** Who produced it: the agent's commands, a person's command, a setup/install log, a dev server... */
  source: string;
  text: string;
};

export function terminalEvent(source: string, text: string): TerminalEvent {
  return { type: "terminal", source, text };
}

/** One server-sent-events frame for an event. */
export function sseFrame(event: unknown): string {
  return `data: ${JSON.stringify(event)}\n\n`;
}

/** Split a growing SSE body into events; returns the parsed events and the unparsed rest. */
export function parseSse(buf: string): { events: unknown[]; rest: string } {
  const events: unknown[] = [];
  let i = buf.indexOf("\n\n");
  while (i >= 0) {
    const frame = buf.slice(0, i);
    buf = buf.slice(i + 2);
    const data = frame
      .split("\n")
      .filter((l) => l.startsWith("data: "))
      .map((l) => l.slice(6))
      .join("\n");
    if (data) {
      try {
        events.push(JSON.parse(data));
      } catch {}
    }
    i = buf.indexOf("\n\n");
  }
  return { events, rest: buf };
}

/** Keep the last `max` characters of a log, cut at a line start. */
export function trimLog(text: string, max = 60_000): string {
  if (text.length <= max) return text;
  const cut = text.slice(-max);
  const nl = cut.indexOf("\n");
  return nl >= 0 && nl < 2000 ? cut.slice(nl + 1) : cut;
}

/** Remove terminal control sequences (for logs stored or shown as plain text). */
export function stripAnsi(s: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: matching escape sequences is the point
  return s.replace(/\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007]*(\u0007|\u001b\\)/g, "");
}

/** Docker's 8-byte-header multiplexed stream (a non-TTY exec or attach), split as it arrives. */
export class StreamDemux {
  private buf = Buffer.alloc(0);
  constructor(private readonly on: (b: Buffer, stream: "out" | "err") => void) {}
  push(chunk: Buffer) {
    this.buf = Buffer.concat([this.buf, chunk]);
    while (this.buf.length >= 8) {
      const len = this.buf.readUInt32BE(4);
      if (this.buf.length < 8 + len) return;
      const kind = this.buf[0];
      const payload = Buffer.from(this.buf.subarray(8, 8 + len));
      this.buf = this.buf.subarray(8 + len);
      if (payload.length) this.on(payload, kind === 2 ? "err" : "out");
    }
  }
}

/**
 * The interactive terminal over a WebSocket (agent computers: the desk proxy's /terminal; any sandbox may speak it).
 * Page → server: text frames of JSON, {"t":"in","d":"<keys>"} or {"t":"resize","cols":120,"rows":32}. Server → page:
 * binary frames of raw TTY output, and one text frame {"t":"exit"} (or {"t":"error","d":"..."}) before it closes.
 */
export type TerminalClientMessage = { t: "in"; d: string } | { t: "resize"; cols: number; rows: number };
export type TerminalServerNotice = { t: "exit" } | { t: "error"; d: string };

export function parseClientMessage(text: string): TerminalClientMessage | null {
  try {
    const m = JSON.parse(text) as Record<string, unknown>;
    if (m.t === "in" && typeof m.d === "string" && m.d.length <= 65536) return { t: "in", d: m.d };
    if (m.t === "resize") {
      const cols = Math.floor(Number(m.cols));
      const rows = Math.floor(Number(m.rows));
      if (cols >= 10 && cols <= 500 && rows >= 3 && rows <= 200) return { t: "resize", cols, rows };
    }
  } catch {}
  return null;
}
