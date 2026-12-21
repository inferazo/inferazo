/**
 * In-app Help (/help): the product documentation in docs/ (docs/README.md is the contents page), read from disk and
 * shown read-only. Pure helpers, shared by the page and its test: which files may be shown, where a Markdown link
 * between pages goes, and heading anchors. Only the product sections are served; the internal notes in docs/*.md
 * (DEPLOY, DECISIONS, ROADMAP ...) are not, and links to them render as plain text.
 */
export const HELP_SECTIONS = ["getting-started", "self-hosting", "admin", "guides", "api", "security"] as const;

const NAME = /^[a-z0-9][a-z0-9-]{0,60}$/;

/** "/help/guides/chat" -> "guides/chat.md"; "/help" -> "README.md". null for anything that is not a help page. */
export function helpFile(slug: string[] | undefined): string | null {
  if (!slug || slug.length === 0) return "README.md";
  if (slug.length !== 2) return null;
  const [section, name] = slug as [string, string];
  if (!(HELP_SECTIONS as readonly string[]).includes(section) || !NAME.test(name)) return null;
  return `${section}/${name}.md`;
}

/**
 * Where a link written in a docs page goes in the app. `from` is the page's file ("guides/chat.md").
 * - "../admin/approvals.md#rules" -> { href: "/help/admin/approvals#rules" }
 * - "#limits" -> the same page's anchor; http(s) and mailto links -> external
 * - anything else (an internal note, a file in the repo) -> null: shown as text, not a link
 */
export function helpLink(from: string, href: string): { href: string; external: boolean } | null {
  if (/^(https?:|mailto:)/i.test(href)) return { href, external: true };
  if (href.startsWith("#")) return { href, external: false };
  if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith("/")) return null;
  const [file = "", frag] = href.split("#", 2);
  const parts = from.split("/").slice(0, -1);
  for (const seg of file.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else parts.push(seg);
  }
  const target = parts.join("/");
  const hash = frag ? `#${frag}` : "";
  if (target === "README.md") return { href: `/help${hash}`, external: false };
  const m = /^([a-z-]+)\/([a-z0-9-]+)\.md$/.exec(target);
  if (!m || helpFile([m[1] ?? "", m[2] ?? ""]) !== target) return null;
  return { href: `/help/${m[1]}/${m[2]}${hash}`, external: false };
}

/** GitHub-style heading anchor: "Voice calls (beta)" -> "voice-calls-beta". */
export function headingId(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");
}

/** The first "# Title" line of a page. */
export function helpTitle(markdown: string): string {
  return /^#\s+(.+)$/m.exec(markdown)?.[1]?.trim() ?? "Help";
}
