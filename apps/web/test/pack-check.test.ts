import { ModelNoAnswerError } from "@inferazo/models";
import { beforeEach, describe, expect, it, vi } from "vitest";

const callModel = vi.fn();
let failWith: Error | null = null;
vi.mock("../lib/server/invoices", () => ({
  callModel: async (...a: unknown[]) => {
    const r = callModel(...a);
    if (failWith) throw failWith;
    return r;
  },
}));
vi.mock("../lib/server/services", () => ({ db: () => ({}) }));
vi.mock("../lib/server/features", () => ({ getFeature: vi.fn(), setFeature: vi.fn() }));

const { runPackCheck, PACK_CHECK_MAX_TOKENS } = await import("../lib/server/packs");
const { packById } = await import("../lib/packs");

const ctx = { tenantId: "t1", userId: "u1", email: "a@b.c" } as any;
const scribe = packById("scribe")!;

describe("a pack's quick model check", () => {
  beforeEach(() => {
    callModel.mockReset();
    failWith = null;
  });

  it("asks with thinking off and room to answer, and says what the model replied", async () => {
    callModel.mockResolvedValue("OK");
    const r = await runPackCheck(ctx, scribe);
    expect(r).toMatchObject({ ok: true, detail: "The model replied: OK" });
    const [, , , , maxTokens, opts] = callModel.mock.calls[0]!;
    expect(maxTokens).toBe(PACK_CHECK_MAX_TOKENS);
    expect(maxTokens).toBeGreaterThanOrEqual(32);
    expect(opts).toEqual({ noThinking: true });
  });

  it("a model that only thought (content null, finish_reason length) fails with the honest reason", async () => {
    const noAnswer = new ModelNoAnswerError({
      text: "",
      model: "qwen/qwen4-35b-a3b",
      finishReason: "length",
      usage: { promptTokens: 20, completionTokens: 8, costUsd: 0 },
    });
    failWith = noAnswer;
    const r = await runPackCheck(ctx, scribe);
    expect(r.ok).toBe(false);
    expect(r.detail).toBe("The model returned no answer (it ran out of tokens while thinking)");
    expect(r.detail).not.toContain("answered");
  });

  it("an empty reply fails and never claims the model answered", async () => {
    callModel.mockResolvedValue("   ");
    const r = await runPackCheck(ctx, scribe);
    expect(r).toMatchObject({ ok: false, detail: "The model returned an empty answer" });
  });
});
