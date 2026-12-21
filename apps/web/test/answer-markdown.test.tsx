import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AnswerMarkdown, sourceLocation, stableMarkdown } from "../lib/answer-markdown";

const render = (text: string, citations: number[] = [], streaming = false) =>
  renderToStaticMarkup(<AnswerMarkdown text={text} citations={citations} streaming={streaming} />);

describe("AnswerMarkdown", () => {
  it("renders headings and bold instead of showing the markdown", () => {
    const html = render("## Notice period\n\nThe lease needs **90 days** [1].", [1]);
    expect(html).toContain("<h2>Notice period</h2>");
    expect(html).toContain("<strong>90 days</strong>");
    expect(html).not.toContain("##");
    expect(html).not.toContain("**");
    expect(html).toContain('<button type="button" class="cite-chip" aria-label="Source 1">1</button>');
  });

  it("renders a GFM table in a scroll box, with a citation chip inside a cell and numbers right-aligned", () => {
    const html = render("| Query | Count |\n|---|---|\n| Refunds [2] | 1,204 |\n", [2]);
    expect(html).toContain('<div class="md-table"><table>');
    expect(html).toContain("<th>Query</th>");
    expect(html).toMatch(/<td>Refunds <button[^>]*class="cite-chip"[^>]*>2<\/button><\/td>/);
    expect(html).toContain('<td class="num">1,204</td>');
    expect(html).not.toContain("|---|");
  });

  it("leaves [n] alone when n is not a cited source", () => {
    expect(render("See [7].", [1])).toContain("See [7].");
  });

  it("never renders raw HTML or script from the model", () => {
    const html = render('Hi <script>alert(1)</script> <img src=x onerror="alert(2)"> [x](javascript:alert(3))');
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("onerror");
    expect(html).not.toContain("javascript:");
  });

  it("opens links in a new tab without an opener", () => {
    expect(render("[docs](https://example.com)")).toContain(
      '<a href="https://example.com" target="_blank" rel="noopener noreferrer">docs</a>',
    );
  });
});

describe("stableMarkdown while streaming", () => {
  it("holds back a table until its separator row has arrived", () => {
    expect(stableMarkdown("Intro\n\n| Query | Intent |", true)).toBe("Intro\n");
    expect(stableMarkdown("Intro\n\n| Query | Intent |\n|---|", true)).toBe("Intro\n");
    expect(stableMarkdown("Intro\n\n| Query | Intent |\n", true)).toBe("Intro\n");
    expect(stableMarkdown("Plain text so far", true)).toBe("Plain text so far");
  });

  it("holds back a half-written last row, and shows everything once finished", () => {
    const partial = "| A | B |\n|---|---|\n| 1 | 2 |\n| 3 |";
    expect(stableMarkdown(partial, true)).toBe("| A | B |\n|---|---|\n| 1 | 2 |");
    expect(stableMarkdown(partial, false)).toBe(partial);
  });
});

describe("sourceLocation", () => {
  it("shows a page for documents and none for spreadsheets", () => {
    expect(sourceLocation("lease.pdf", 3)).toBe(" · p. 3");
    expect(sourceLocation("queries.csv", 1)).toBe("");
    expect(sourceLocation("Budget.XLSX", 1)).toBe("");
    expect(sourceLocation("notes.txt", null)).toBe("");
  });
});

describe("code blocks", () => {
  it("get a language label and a Copy button", () => {
    const html = render("Fixed:\n\n```python\nprint('hi')\n```\n");
    expect(html).toContain('<div class="md-code">');
    expect(html).toContain("<span>python</span>");
    expect(html).toMatch(/<button type="button" class="copy-btn" aria-label="Copy code">Copy<\/button>/);
    expect(html).toContain("print(&#x27;hi&#x27;)");
  });
});
