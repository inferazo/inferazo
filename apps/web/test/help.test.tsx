import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { HELP_SECTIONS, headingId, helpFile, helpLink, helpTitle } from "../lib/help";
import { HelpView } from "../lib/help-view";

const DOCS = path.join(import.meta.dirname, "../../../docs");

describe("help pages", () => {
  it("serves only the contents page and pages inside the product sections", () => {
    expect(helpFile(undefined)).toBe("README.md");
    expect(helpFile([])).toBe("README.md");
    expect(helpFile(["guides", "chat"])).toBe("guides/chat.md");
    expect(helpFile(["guides"])).toBeNull();
    expect(helpFile(["internal", "deploy"])).toBeNull();
    expect(helpFile(["guides", ".."])).toBeNull();
    expect(helpFile(["guides", "../DEPLOY"])).toBeNull();
    expect(helpFile(["..", "DEPLOY"])).toBeNull();
    expect(helpFile(["guides", "chat", "x"])).toBeNull();
    expect(helpFile(["guides", "Chat.md"])).toBeNull();
  });

  it("turns links between pages into /help links and leaves other files as text", () => {
    expect(helpLink("guides/chat.md", "bots.md")).toEqual({ href: "/help/guides/bots", external: false });
    expect(helpLink("guides/chat.md", "../admin/approvals.md#review-modes")).toEqual({
      href: "/help/admin/approvals#review-modes",
      external: false,
    });
    expect(helpLink("README.md", "guides/chat.md")).toEqual({ href: "/help/guides/chat", external: false });
    expect(helpLink("guides/chat.md", "../README.md")).toEqual({ href: "/help", external: false });
    expect(helpLink("guides/chat.md", "#memory")).toEqual({ href: "#memory", external: false });
    expect(helpLink("README.md", "DEPLOY.md")).toBeNull();
    expect(helpLink("guides/chat.md", "../../infra/.env.example")).toBeNull();
    expect(helpLink("guides/chat.md", "../../../etc/passwd")).toBeNull();
    expect(helpLink("guides/chat.md", "/settings")).toBeNull();
    expect(helpLink("guides/chat.md", "javascript:alert(1)")).toBeNull();
    expect(helpLink("guides/chat.md", "https://example.com/x")).toEqual({
      href: "https://example.com/x",
      external: true,
    });
  });

  it("gives headings GitHub-style anchors", () => {
    expect(headingId("Voice calls")).toBe("voice-calls");
    expect(headingId("What leaves the server, and when")).toBe("what-leaves-the-server-and-when");
    expect(helpTitle("# Chat\n\nFor everyone.")).toBe("Chat");
  });

  it("renders Markdown without raw HTML, images or links out of the docs", () => {
    const html = renderToStaticMarkup(
      <HelpView
        file="guides/chat.md"
        markdown={
          "# Chat\n\n## Voice calls\n\nSee [Bots](bots.md) and [the deploy note](../DEPLOY.md).\n\n" +
          "![x](https://example.com/a.png)\n\n<script>alert(1)</script>\n\n| A | B |\n|---|---|\n| 1 | 2 |\n"
        }
      />,
    );
    expect(html).toContain('<h2 id="voice-calls">Voice calls</h2>');
    expect(html).toContain('href="/help/guides/bots"');
    expect(html).toContain("<span>the deploy note</span>");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<script");
    expect(html).toContain('<div class="md-table"><table>');
  });
});

/** The docs themselves: every page has a title and a "For ..." line, and every link between pages resolves. */
describe("product documentation", () => {
  const files = [
    "README.md",
    ...HELP_SECTIONS.flatMap((s) =>
      existsSync(path.join(DOCS, s))
        ? readdirSync(path.join(DOCS, s))
            .filter((f) => f.endsWith(".md"))
            .map((f) => `${s}/${f}`)
        : [],
    ),
  ];
  const read = (f: string) => readFileSync(path.join(DOCS, f), "utf8");
  const anchors = (md: string) =>
    new Set(
      md
        .replace(/```[\s\S]*?```/g, "")
        .split("\n")
        .filter((l) => /^#{1,4}\s/.test(l))
        .map((l) => headingId(l.replace(/^#+\s+/, "").replace(/[`*]/g, ""))),
    );

  it("has every section, and every page is one the app can show", () => {
    for (const s of HELP_SECTIONS)
      expect(
        files.some((f) => f.startsWith(`${s}/`)),
        s,
      ).toBe(true);
    for (const f of files.slice(1)) expect(helpFile(f.replace(/\.md$/, "").split("/")), f).toBe(f);
  });

  it("starts every page with a title and one line saying who it is for", () => {
    for (const f of files) {
      const lines = read(f).split("\n");
      expect(lines[0], f).toMatch(/^# \S/);
      expect(lines[1], f).toBe("");
      if (f !== "README.md") expect(lines[2], f).toMatch(/^For /);
    }
  });

  it("links only to files and headings that exist, and the contents page lists every page", () => {
    const broken: string[] = [];
    for (const f of files) {
      const md = read(f).replace(/```[\s\S]*?```/g, "");
      for (const m of md.matchAll(/\]\(([^)\s]+)\)/g)) {
        const href = m[1] ?? "";
        if (/^(https?:|mailto:)/.test(href)) continue;
        const [file = "", frag] = href.split("#", 2);
        const target = file ? path.join(path.dirname(path.join(DOCS, f)), file) : path.join(DOCS, f);
        if (!existsSync(target)) broken.push(`${f}: ${href} (no such file)`);
        else if (frag && target.endsWith(".md") && !anchors(readFileSync(target, "utf8")).has(frag))
          broken.push(`${f}: ${href} (no such heading)`);
      }
    }
    expect(broken).toEqual([]);
    const index = read("README.md");
    for (const f of files.slice(1)) expect(index, `README.md lists ${f}`).toContain(`(${f})`);
  });

  it("has no raw HTML or <placeholders> outside code (the app drops them)", () => {
    for (const f of files) {
      const text = read(f)
        .replace(/```[\s\S]*?```/g, "")
        .replace(/`[^`\n]*`/g, "");
      expect(text.match(/<[A-Za-z/][^>\n]{0,40}>/g) ?? [], f).toEqual([]);
    }
  });

  it("makes no compliance claims", () => {
    for (const f of files) expect(read(f), f).not.toMatch(/\b(HIPAA|GDPR|SOC ?2|ISO ?27001)[- ]compliant\b/i);
  });
});
