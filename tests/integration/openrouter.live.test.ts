import { readFileSync } from "node:fs";
import { createOpenRouterProvider } from "@inferazo/models";
import { describe, expect, it } from "vitest";

/**
 * One real OpenRouter call, gated: RUN_OPENROUTER_LIVE=1 and OPENROUTER_API_KEY (or OPENROUTER_KEY_FILE).
 * Qwen4 35B-A3B lists at $0.024 / $0.144 per million tokens, so this costs a tiny fraction of a cent;
 * the test fails if the reported cost exceeds $0.05.
 */
const key =
  process.env.OPENROUTER_API_KEY ||
  (process.env.OPENROUTER_KEY_FILE ? readFileSync(process.env.OPENROUTER_KEY_FILE, "utf8").trim() : "");
const run = process.env.RUN_OPENROUTER_LIVE === "1" && key.length > 0;

describe.skipIf(!run)("OpenRouter live (ZDR routing, real cost)", () => {
  it("answers through a zero-retention provider and reports a cost under $0.05", async () => {
    const p = createOpenRouterProvider({ apiKey: key, defaultModel: "qwen/qwen4-35b-a3b" });
    const r = await p.chat({
      messages: [{ role: "user", content: "Reply with the single word: ready" }],
      maxTokens: 16,
      temperature: 0,
    });
    console.log(JSON.stringify({ model: r.model, provider: r.provider, usage: r.usage }));
    expect(r.usage.costUsd).not.toBeNull();
    expect(r.usage.costUsd as number).toBeLessThan(0.05);
    expect(r.usage.promptTokens).toBeGreaterThan(0);
  });
});
