/**
 * The tabs at the top of Ask. Each has its own address (/ask, /ask/scribe, ... /ask/code) so links and the back
 * button work. Create makes carousels and short videos. Library lists everything the workspace made in Images, Voice,
 * Create and Scribe. Scribe, Voice, Images & video, Coding, Bots and Agent computers used to be their own sidebar pages;
 * their old addresses (and the short-lived /ask?tab=...) redirect here. Computers is no longer a tab: a bot uses its
 * computer from its chat (Ask → Bots), and /ask/computers redirects there.
 */
export const ASK_TABS = [
  { key: "chat", label: "Chat", href: "/ask" },
  { key: "bots", label: "Bots", href: "/ask/bots" },
  { key: "scribe", label: "Scribe", href: "/ask/scribe" },
  { key: "voice", label: "Voice", href: "/ask/voice" },
  { key: "images", label: "Images", href: "/ask/images" },
  { key: "create", label: "Create", href: "/ask/create" },
  { key: "library", label: "Library", href: "/ask/library" },
  { key: "data", label: "Data", href: "/ask/data" },
  { key: "code", label: "Code", href: "/ask/code" },
] as const;
export type AskTab = (typeof ASK_TABS)[number]["key"];

const ALIAS: Record<string, AskTab> = {
  media: "images",
  video: "images",
  coding: "code",
  tts: "voice",
  notes: "scribe",
  routines: "bots",
  room: "bots",
  // Ask → Computers was removed (18 Dec 2026): a bot uses its computer from its chat.
  computer: "bots",
  computers: "bots",
  gallery: "library",
  carousel: "create",
  carousels: "create",
  database: "data",
  sql: "data",
};

/** A tab name (from ?tab= or an old page name) to a tab; anything else (missing, unknown, repeated) is Chat. */
export function parseTab(v: string | string[] | null | undefined): AskTab {
  const raw = (Array.isArray(v) ? v[0] : v)?.trim().toLowerCase() ?? "";
  const t = ALIAS[raw] ?? raw;
  return (ASK_TABS.some((x) => x.key === t) ? t : "chat") as AskTab;
}

/** The tab a path belongs to: /ask/bots/routines is Bots, /ask is Chat. */
export function tabFromPath(path: string): AskTab {
  const seg = path.split(/[?#]/)[0]?.split("/")[2] ?? "";
  return parseTab(seg);
}

export function tabHref(t: AskTab): string {
  return ASK_TABS.find((x) => x.key === t)?.href ?? "/ask";
}

/** Arrow keys, Home and End move between tabs (WAI-ARIA tabs pattern); returns the tab to focus, or null. */
export function tabKeyTarget(current: AskTab, key: string): AskTab | null {
  const i = ASK_TABS.findIndex((x) => x.key === current);
  const n = ASK_TABS.length;
  const at = (j: number) => ASK_TABS[((j % n) + n) % n]?.key ?? "chat";
  if (key === "ArrowRight") return at(i + 1);
  if (key === "ArrowLeft") return at(i - 1);
  if (key === "Home") return at(0);
  if (key === "End") return at(n - 1);
  return null;
}
