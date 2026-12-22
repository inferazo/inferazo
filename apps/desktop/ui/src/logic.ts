/**
 * Pure parts of the app's own pages (tested in apps/desktop/test): which view a hash opens, the words on the
 * server chooser and the approval card. The Rust side checks everything again (config.rs, approval.rs).
 */

export type View = "choose" | "settings" | "link" | "local" | "opening";
export type Kind = "cloud" | "local" | "existing";

export interface Server {
  id: string;
  name: string;
  url: string;
  kind: Kind;
  has_headers: boolean;
  connect: "not_paired" | "paired" | "removed";
}

export interface ConnectStatus {
  state: "off" | "not_installed" | "starting" | "online" | "reconnecting" | "removed";
  routed: number;
  message: string;
}

export interface Card {
  request: {
    id: string;
    kind: "open_file" | "run";
    bot: string;
    person: string;
    reason: string;
    command: string | null;
    cwd: string | null;
    expiresAt: number;
  };
  server: string;
  server_id: string;
  shown_at: number;
  deadline: number;
  title: string;
}

/** "#settings" -> settings; "#link=izp1..." -> link with the code; anything else -> choose. */
export function route(hash: string): { view: View; code?: string } {
  const h = hash.replace(/^#/, "");
  if (h === "settings") return { view: "settings" };
  if (h === "local") return { view: "local" };
  if (h === "link") return { view: "link" };
  if (h.startsWith("link=")) return { view: "link", code: decodeURIComponent(h.slice(5)) };
  // "Opening <server>…" while the server's first page loads (lib.rs open_main_at); the name is form-encoded.
  if (h.startsWith("opening=")) return { view: "opening", code: decodeURIComponent(h.slice(8).replace(/\+/g, " ")) };
  return { view: "choose" };
}

export const CHOICES: { kind: Kind; title: string; says: string }[] = [
  { kind: "cloud", title: "app.inferazo.com", says: "Hosted by us. Nothing to install." },
  { kind: "local", title: "This computer", says: "Your data stays on this computer." },
  { kind: "existing", title: "Existing server", says: "Connect to a server you or your team already run." },
];

export function connectText(c: ConnectStatus, bundled: boolean): string {
  if (!bundled && c.state !== "online") return "Inferazo Connect is not included in this build.";
  switch (c.state) {
    case "online":
      return `Routing your bots' traffic through this computer · ${c.routed} connection${c.routed === 1 ? "" : "s"}`;
    case "starting":
      return "Starting…";
    case "reconnecting":
      return c.message || "Reconnecting…";
    case "removed":
      return "This computer was removed in the server's Settings. Connect it again there.";
    case "not_installed":
      return "Inferazo Connect is not included in this build.";
    default:
      return "Not connected: in the server's Settings → Permissions → Network, choose Connect this desktop app.";
  }
}

/** Seconds left on a card (never below 0). */
export const secondsLeft = (c: Pick<Card, "deadline">, now: number) =>
  Math.max(0, Math.ceil((c.deadline - now) / 1000));

/** What the card shows, line by line. The command is shown exactly as it will run. */
export function cardLines(c: Card): { label: string; value: string; code?: boolean }[] {
  const r = c.request;
  const out: { label: string; value: string; code?: boolean }[] = [];
  if (r.kind === "run") {
    out.push({ label: "Command", value: r.command ?? "", code: true });
    out.push({ label: "In folder", value: r.cwd?.trim() ? r.cwd : "your home folder", code: !!r.cwd?.trim() });
  } else {
    out.push({ label: "What happens", value: "You choose one file; only that file's text is sent to the bot." });
  }
  if (r.reason.trim()) out.push({ label: "Why", value: r.reason.trim() });
  if (r.person.trim()) out.push({ label: "Asked for", value: r.person.trim() });
  out.push({ label: "Server", value: c.server });
  return out;
}

/** "Name: value" lines: a quick check while typing (the app checks again). */
export function headersProblem(text: string): string | null {
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!.trim();
    if (!l || l.startsWith("#")) continue;
    const at = l.indexOf(":");
    if (at <= 0) return `Line ${i + 1}: write it as Name: value`;
    if (!/^[A-Za-z0-9_-]+$/.test(l.slice(0, at).trim()))
      return `Line ${i + 1}: a header name has only letters, digits and -`;
    if (!l.slice(at + 1).trim()) return `Line ${i + 1}: give it a value`;
  }
  return null;
}
