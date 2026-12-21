import { describe, expect, it } from "vitest";
import {
  applyChanges,
  cleanSpec,
  diffBlocks,
  markdownToSpec,
  officeFilename,
  parseSpecJson,
  SpecError,
  specToMarkdown,
  splitBlocks,
} from "../src";

describe("office specs", () => {
  it("drops unknown blocks and caps text", () => {
    const s = cleanSpec("docx", {
      title: "T",
      blocks: [
        { type: "heading", level: 9, text: "H" },
        { type: "script", text: "x" },
        { type: "paragraph", text: "a".repeat(30_000) },
        { type: "table", header: ["A"], rows: [["1", "2"]] },
        "junk",
      ],
    });
    expect(s).toMatchObject({ title: "T" });
    const blocks = (s as any).blocks;
    expect(blocks.map((b: any) => b.type)).toEqual(["heading", "paragraph", "table"]);
    expect(blocks[0].level).toBe(2);
    expect(blocks[1].text).toHaveLength(20_000);
    expect(blocks[2].rows).toEqual([["1"]]);
  });

  it("refuses an empty or non-object spec", () => {
    expect(() => cleanSpec("pdf", [])).toThrow(SpecError);
    expect(() => cleanSpec("pptx", { slides: [] })).toThrow("no slides");
    expect(() => cleanSpec("xlsx", { sheets: [{ name: "a", rows: [] }] })).toThrow("no rows");
  });

  it("keeps numbers in sheets and cleans sheet names", () => {
    const s = cleanSpec("xlsx", {
      sheets: [{ name: "Q1/Q2", columns: ["a"], rows: [[1, "x", null, true, {}]] }],
    }) as any;
    expect(s.sheets[0].name).toBe("Q1 Q2");
    expect(s.sheets[0].rows[0]).toEqual([1, "x", null, true, ""]);
  });

  it("reads JSON out of a fenced answer", () => {
    expect(parseSpecJson('Here:\n```json\n{"title":"x","blocks":[]}\n```')).toEqual({ title: "x", blocks: [] });
    expect(() => parseSpecJson("no json")).toThrow(SpecError);
  });

  it("turns Markdown into a document spec and back", () => {
    const md =
      "# Plan\n\nIntro with **bold** and [a link](https://x.example).\n\n## Steps\n\n1. One\n2. Two\n\n- a\n  - b\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n> quote\n\n---\n";
    const s = markdownToSpec("Plan", md);
    expect(s.blocks[0]).toEqual({ type: "paragraph", text: "Intro with **bold** and a link (https://x.example)." });
    expect(s.blocks.map((b) => b.type)).toEqual([
      "paragraph",
      "heading",
      "numbered",
      "bullets",
      "table",
      "quote",
      "rule",
    ]);
    expect(s.blocks[3]).toEqual({ type: "bullets", items: ["a", "  b"] });
    expect(s.blocks[4]).toEqual({ type: "table", header: ["A", "B"], rows: [["1", "2"]] });
    const back = specToMarkdown(s);
    expect(back).toContain("1. One\n2. Two");
    expect(back).toContain("| A | B |");
  });

  it("names files safely", () => {
    expect(officeFilename("../../etc/passwd: report", "docx")).toBe(".. .. etc passwd report.docx");
    expect(officeFilename("", "pdf")).toBe("document.pdf");
  });
});

describe("tracked changes", () => {
  const base = "# T\n\nFirst para.\n\nSecond para.\n\n- a\n- b\n\nLast.\n";
  it("finds each changed run and applies only the accepted ones", () => {
    const next = "# T\n\nFirst para, edited.\n\nSecond para.\n\n- a\n- b\n\nNew block.\n\nLast.\n";
    const b = splitBlocks(base);
    expect(b).toHaveLength(5);
    const ch = diffBlocks(b, splitBlocks(next));
    expect(ch).toEqual([
      { id: 0, at: 1, before: ["First para."], after: ["First para, edited."] },
      { id: 1, at: 4, before: [], after: ["New block."] },
    ]);
    expect(applyChanges(b, ch, new Set([0, 1]))).toBe(next);
    expect(applyChanges(b, ch, new Set([1]))).toBe(
      "# T\n\nFirst para.\n\nSecond para.\n\n- a\n- b\n\nNew block.\n\nLast.\n",
    );
    expect(applyChanges(b, ch, new Set())).toBe(base);
  });
  it("deletes blocks", () => {
    const b = splitBlocks(base);
    const ch = diffBlocks(b, splitBlocks("# T\n\nLast.\n"));
    expect(ch).toHaveLength(1);
    expect(ch[0]!.before).toHaveLength(3);
    expect(applyChanges(b, ch, new Set([0]))).toBe("# T\n\nLast.\n");
  });
  it("ignores whitespace-only differences", () => {
    expect(diffBlocks(splitBlocks(base), splitBlocks(base.replace("First para.", "First   para.")))).toEqual([]);
  });
});
