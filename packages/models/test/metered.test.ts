import { describe, expect, it } from "vitest";
import { type ChatProvider, MemorySpendMeter, meteredChat, SpendCapReachedError } from "../src/index";

function fakeProvider(cost: number): ChatProvider & { calls: number } {
  return {
    kind: "openrouter",
    defaultModel: "m",
    calls: 0,
    async chat() {
      this.calls++;
      return { text: "ok", model: "m", usage: { promptTokens: 1, completionTokens: 1, costUsd: cost } };
    },
  };
}

describe("meteredChat spend cap (in-memory meter)", () => {
  it("refuses once the cap is reached and does not call the model", async () => {
    const meter = new MemorySpendMeter(new Map([["t1", 2]]));
    const provider = fakeProvider(0.7);
    const req = { messages: [{ role: "user" as const, content: "q" }], maxTokens: 10 };
    const opts = { provider, meter, tenantId: "t1", fallbackReserveUsd: 0.01 };
    await meteredChat(opts, req);
    await meteredChat(opts, req);
    await meteredChat(opts, req); // 2.1 spent: over the cap by the last call's actual cost
    await expect(meteredChat(opts, req)).rejects.toBeInstanceOf(SpendCapReachedError);
    expect(provider.calls).toBe(3);
  });

  it("releases the reservation when the call fails", async () => {
    const meter = new MemorySpendMeter(new Map([["t1", 1]]));
    const provider: ChatProvider = {
      kind: "openrouter",
      defaultModel: "m",
      chat: async () => {
        throw new Error("boom");
      },
    };
    await expect(
      meteredChat({ provider, meter, tenantId: "t1", fallbackReserveUsd: 0.5 }, { messages: [] }),
    ).rejects.toThrow("boom");
    expect(meter.reserved.get("t1")).toBe(0);
  });

  it("counts tenants separately", async () => {
    const meter = new MemorySpendMeter(
      new Map([
        ["a", 1],
        ["b", 1],
      ]),
    );
    const p = fakeProvider(1);
    await meteredChat({ provider: p, meter, tenantId: "a" }, { messages: [] });
    await expect(meteredChat({ provider: p, meter, tenantId: "a" }, { messages: [] })).rejects.toThrow(
      SpendCapReachedError,
    );
    await meteredChat({ provider: p, meter, tenantId: "b" }, { messages: [] });
  });
});
