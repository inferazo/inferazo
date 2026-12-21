/**
 * Pure helpers for a bot's page (Ask → Bots → a bot): routine wording, the Library's filters and groups. Kept apart
 * from the components so tests can check them without a browser.
 */

/**
 * The routines list's wording, closer to how people say it: "Every day at 16:00 (Africa/Nairobi)" becomes "Every day
 * around 4:00 PM", with the zone kept only when it isn't the viewer's own.
 */
export function friendlyWhen(when: string, viewerZone = localZone()): string {
  return when.replace(/ at (\d{1,2}):(\d{2})(?: \(([^)]+)\))?/, (_m, h: string, min: string, zone?: string) => {
    const hour = Number(h);
    const t = `${hour % 12 === 0 ? 12 : hour % 12}:${min} ${hour < 12 ? "AM" : "PM"}`;
    return ` around ${t}${zone && zone !== viewerZone ? ` (${zone})` : ""}`;
  });
}

function localZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    return "UTC";
  }
}

export interface RoutineRow {
  id: string;
  name: string;
  botId: string;
  enabled: boolean;
  when: string;
  finished?: boolean;
  trigger: string;
}

/** The rows the panel shows: this bot's routines, on ones first then by name, first `limit` unless expanded. */
export function routineRows<T extends RoutineRow>(all: T[], botId: string, expanded: boolean, limit = 5) {
  const mine = all
    .filter((r) => r.botId === botId)
    .sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.name.localeCompare(b.name));
  // `own`: the person's routines, without the built-in first-week check-ins (the "Create a routine" suggestion
  // still shows beside them)
  const own = mine.filter(
    (r) => (r as { config?: { builtin?: unknown } | null }).config?.builtin !== "checkins",
  ).length;
  return {
    rows: expanded ? mine : mine.slice(0, limit),
    more: Math.max(0, mine.length - limit),
    total: mine.length,
    own,
  };
}

export type LibraryKind = "page" | "media" | "link" | "file";
export const LIBRARY_FILTERS: { key: "all" | LibraryKind; label: string }[] = [
  { key: "all", label: "All" },
  { key: "page", label: "Pages" },
  { key: "media", label: "Media" },
  { key: "link", label: "Links" },
  { key: "file", label: "Files" },
];

export interface BotLibraryItem {
  id: string;
  kind: LibraryKind;
  /** recording | screenshot | answer | site | link | document | clip */
  type: string;
  name: string;
  detail: string | null;
  createdAt: string;
  /** Where it opens: a file URL, an outside link, or null when the viewer shows `text`. */
  url: string | null;
  text: string | null;
}

export type DateRange = "any" | "today" | "week" | "older";

export interface LibraryFilter {
  kind: "all" | LibraryKind;
  q: string;
  type?: string;
  range?: DateRange;
}

/** Search (name, detail and text), the chip, the type and date filters; newest first. */
export function filterBotLibrary(items: BotLibraryItem[], f: LibraryFilter, now = new Date()): BotLibraryItem[] {
  const q = f.q.trim().toLowerCase();
  return items
    .filter((i) => f.kind === "all" || i.kind === f.kind)
    .filter((i) => !f.type || f.type === "all" || i.type === f.type)
    .filter((i) => !f.range || f.range === "any" || groupOf(i.createdAt, now) === f.range)
    .filter(
      (i) =>
        !q ||
        i.name.toLowerCase().includes(q) ||
        (i.detail ?? "").toLowerCase().includes(q) ||
        (i.text ?? "").toLowerCase().includes(q),
    )
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** today: since local midnight; week: the 7 days before that; older: the rest. */
export function groupOf(at: string, now = new Date()): "today" | "week" | "older" {
  const t = new Date(at).getTime();
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (t >= midnight) return "today";
  if (t >= midnight - 7 * 86_400_000) return "week";
  return "older";
}

export const GROUPS: { key: "today" | "week" | "older"; label: string }[] = [
  { key: "today", label: "Today" },
  { key: "week", label: "This week" },
  { key: "older", label: "Older" },
];

/** Items split into Today / This week / Older, each cut to `per` unless that group is expanded. */
export function groupLibrary(items: BotLibraryItem[], expanded: Record<string, boolean>, per = 5, now = new Date()) {
  return GROUPS.map((g) => {
    const all = items.filter((i) => groupOf(i.createdAt, now) === g.key);
    return { ...g, items: expanded[g.key] ? all : all.slice(0, per), more: Math.max(0, all.length - per) };
  }).filter((g) => g.items.length > 0);
}

/** Links in a bot's message: markdown links and bare http(s) URLs, each once, without trailing punctuation. */
export function linksIn(body: string): { url: string; label: string }[] {
  const out = new Map<string, string>();
  for (const m of body.matchAll(/\[([^\]]{1,200})\]\((https?:\/\/[^\s)]+)\)/g)) out.set(m[2]!, m[1]!);
  const bare = body.replace(/\[([^\]]{1,200})\]\((https?:\/\/[^\s)]+)\)/g, " ");
  for (const m of bare.matchAll(/https?:\/\/[^\s<>()"'`]+/g)) {
    const url = m[0].replace(/[.,;:!?]+$/, "");
    if (!out.has(url)) out.set(url, url);
  }
  return [...out].map(([url, label]) => ({ url, label }));
}

/** Text a bot's answer is read aloud from: markdown marks, code blocks and links' addresses dropped. */
export function speakableText(body: string, max = 1500): string {
  const t = body
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/^\s*#+\s*/gm, "")
    .replace(/[*_`>|~]+/g, "")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{2,}/g, "\n")
    .trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("\n"));
  return (end > max / 2 ? cut.slice(0, end + 1) : cut).trim();
}
