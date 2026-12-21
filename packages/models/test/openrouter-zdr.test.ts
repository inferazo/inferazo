import { describe, expect, it } from "vitest";
import {
  type ChatProvider,
  createLocalProvider,
  createOpenRouterProvider,
  type FetchLike,
  ZDR_PROVIDER_ROUTING,
} from "../src/index";

function recordingFetch(cost = 0.001) {
  const bodies: any[] = [];
  const fetch: FetchLike = async (_url, init) => {
    bodies.push(JSON.parse(String(init.body)));
    return new Response(
      JSON.stringify({
        id: "gen-1",
        model: "qwen/qwen4-35b-a3b",
        provider: "DeepInfra",
        choices: [{ message: { role: "assistant", content: "ok" } }],
        usage: { prompt_tokens: 10, completion_tokens: 2, cost },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  return { fetch, bodies };
}

describe("OpenRouter ZDR routing", () => {
  const msg = [{ role: "user" as const, content: "hi" }];

  it("always sends provider.data_collection=deny and provider.zdr=true", async () => {
    const { fetch, bodies } = recordingFetch();
    const p = createOpenRouterProvider({ apiKey: "k", defaultModel: "qwen/qwen4-35b-a3b", fetch });
    await p.chat({ messages: msg });
    expect(bodies[0].provider).toEqual({ data_collection: "deny", zdr: true });
  });

  it("cannot be weakened by caller-supplied extra fields", async () => {
    const { fetch, bodies } = recordingFetch();
    const p = createOpenRouterProvider({ apiKey: "k", defaultModel: "m", fetch });
    await p.chat({
      messages: msg,
      extra: { provider: { data_collection: "allow", zdr: false, order: ["deepinfra"] } },
    });
    expect(bodies[0].provider.data_collection).toBe("deny");
    expect(bodies[0].provider.zdr).toBe(true);
    // Non-weakening fields the caller set are kept.
    expect(bodies[0].provider.order).toEqual(["deepinfra"]);
  });

  it("sends it on every call, for every model", async () => {
    const { fetch, bodies } = recordingFetch();
    const p: ChatProvider = createOpenRouterProvider({ apiKey: "k", defaultModel: "a", fetch });
    for (const model of ["qwen/qwen4-35b-a3b", "google/gemma-4-26b-a4b-it", undefined]) {
      await p.chat({ model, messages: msg });
    }
    expect(bodies).toHaveLength(3);
    for (const b of bodies) expect(b.provider).toMatchObject(ZDR_PROVIDER_ROUTING);
  });

  it("reads usage.cost from the response", async () => {
    const { fetch } = recordingFetch(0.0123);
    const p = createOpenRouterProvider({ apiKey: "k", defaultModel: "a", fetch });
    const r = await p.chat({ messages: msg });
    expect(r.usage.costUsd).toBe(0.0123);
    expect(r.provider).toBe("DeepInfra");
  });

  it("the routing object is frozen", () => {
    expect(Object.isFrozen(ZDR_PROVIDER_ROUTING)).toBe(true);
  });

  it("local provider sends no OpenRouter routing and reports zero cost", async () => {
    const fetch: FetchLike = async (_u, init) => {
      const body = JSON.parse(String(init.body));
      expect(body.provider).toBeUndefined();
      return new Response(
        JSON.stringify({ choices: [{ message: { content: "x" } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }),
      );
    };
    const p = createLocalProvider({ baseUrl: "http://llm.local:8000/v1", defaultModel: "qwen4", fetch });
    const r = await p.chat({ messages: msg });
    expect(r.usage.costUsd).toBe(0);
  });
});
