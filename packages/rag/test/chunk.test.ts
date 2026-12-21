import { describe, expect, it } from "vitest";
import { buildAnswerMessages, chunkPages, chunkText, extractCitations, isRefusal } from "../src/index";

describe("chunking", () => {
  it("keeps short text whole", () => {
    expect(chunkText("Short text.")).toEqual(["Short text."]);
  });

  it("splits long text into ~1000-char chunks with overlap", () => {
    const para = "The tenant must give ninety days written notice. ".repeat(80);
    const chunks = chunkText(para);
    expect(chunks.length).toBeGreaterThan(3);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(1000);
    // overlap: the start of chunk 2 appears at the end of chunk 1
    const c0 = chunks[0] ?? "";
    const c1 = chunks[1] ?? "";
    expect(c0).toContain(c1.slice(0, 30));
  });

  it("keeps page numbers", () => {
    const chunks = chunkPages([
      { page: 1, text: "Page one." },
      { page: 2, text: "Page two." },
    ]);
    expect(chunks.map((c) => [c.index, c.page])).toEqual([
      [0, 1],
      [1, 2],
    ]);
  });
});

describe("citations", () => {
  const hit = (n: number) => ({
    id: String(n),
    score: 1,
    tenant_id: "t",
    document_id: `d${n}`,
    filename: `f${n}.pdf`,
    page: n,
    chunk_index: 0,
    text: `text ${n}`,
  });

  it("numbers sources and maps [n] back", () => {
    const { messages, sources } = buildAnswerMessages("q?", [hit(1), hit(2)]);
    expect(messages[messages.length - 1]?.content).toContain("[2] f2.pdf, page 2");
    const cited = extractCitations("Answer [2] and also [2][1]. Bogus [9].", sources);
    expect(cited.map((c) => c.n)).toEqual([2, 1]);
  });

  it("recognises the refusal", () => {
    expect(isRefusal("Not in the documents.")).toBe(true);
    expect(isRefusal("It is 90 days [1].")).toBe(false);
  });
});
