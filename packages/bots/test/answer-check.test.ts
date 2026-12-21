import { describe, expect, it } from "vitest";
import { checkPrompt, parseCheck } from "../src/answer-check";
import { isModelUse, optionId } from "../src/model-chain";

describe("second opinion", () => {
  it("reads the checker's JSON, even wrapped in prose or a fence", () => {
    expect(parseCheck('{"issues": []}', "m")).toEqual({ model: "m", status: "ok", issues: [] });
    expect(parseCheck('Here:\n```json\n{"issues": ["Wrong date", "  "]}\n```', "m")).toEqual({
      model: "m",
      status: "issues",
      issues: ["Wrong date"],
    });
  });

  it("anything unreadable is a failed check, never an invented issue", () => {
    expect(parseCheck("Looks fine to me", "m").status).toBe("failed");
    expect(parseCheck('{"issues": "none"}', "m").status).toBe("failed");
    expect(parseCheck("{broken", "m").status).toBe("failed");
  });

  it("keeps at most five short issues", () => {
    const many = JSON.stringify({ issues: Array.from({ length: 9 }, (_, i) => `Issue ${i} ${"x".repeat(400)}`) });
    const r = parseCheck(many, "m");
    expect(r.issues).toHaveLength(5);
    expect(r.issues[0]!.length).toBeLessThanOrEqual(300);
  });

  it("puts the question, sources and answer in the prompt, cut to size", () => {
    const p = checkPrompt("Q?", "A".repeat(20_000), [{ n: 1, text: "lease.pdf: 60 days" }]);
    expect(p).toContain("[1] lease.pdf: 60 days");
    expect(p.length).toBeLessThan(13_000);
    expect(checkPrompt("Q?", "A", [])).toContain("no sources");
  });
});

describe("model options", () => {
  it("names an option by source and model; the mode's own source is builtin", () => {
    expect(optionId(null, "local-qwen")).toBe("builtin::local-qwen");
    expect(optionId("src-1", "qwen/qwen4")).toBe("src-1::qwen/qwen4");
    expect(isModelUse("ask")).toBe(true);
    expect(isModelUse("bots")).toBe(true);
    expect(isModelUse("anything")).toBe(false);
  });
});
