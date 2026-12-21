import { describe, expect, it } from "vitest";
import {
  createLocalProvider,
  createOpenRouterProvider,
  type FetchLike,
  MemorySpendMeter,
  ModelNoAnswerError,
  meteredChat,
} from "../src/index";

const msg = [{ role: "user" as const, content: "Ready?" }];

/** A thinking model's reply to a tiny max_tokens: reasoning only, content null, finish_reason length. */
function thinkingOnly(): { fetch: FetchLike; bodies: any[] } {
  const bodies: any[] = [];
  const fetch: FetchLike = async (_u, init) => {
    bodies.push(JSON.parse(String(init.body)));
    return Response.json({
      id: "gen-x",
      model: "qwen/qwen4-35b-a3b",
      choices: [
        { message: { role: "assistant", content: null, reasoning: "The user asks..." }, finish_reason: "length" },
      ],
      usage: { prompt_tokens: 20, completion_tokens: 8, cost: 0.00001 },
    });
  };
  return { fetch, bodies };
}

function answers(text: string): { fetch: FetchLike; bodies: any[] } {
  const bodies: any[] = [];
  const fetch: FetchLike = async (_u, init) => {
    bodies.push(JSON.parse(String(init.body)));
    return Response.json({
      id: "gen-y",
      model: "m",
      choices: [{ message: { role: "assistant", content: text }, finish_reason: "stop" }],
      usage: { prompt_tokens: 20, completion_tokens: 2, cost: 0.00001 },
    });
  };
  return { fetch, bodies };
}

describe("short calls on a thinking model", () => {
  it("noThinking turns reasoning off on OpenRouter and through the chat template on local servers", async () => {
    const or = answers("OK");
    await createOpenRouterProvider({ apiKey: "k", defaultModel: "m", fetch: or.fetch }).chat({
      messages: msg,
      maxTokens: 32,
      noThinking: true,
    });
    expect(or.bodies[0].reasoning).toEqual({ enabled: false });
    expect(or.bodies[0].chat_template_kwargs).toBeUndefined();
    expect(or.bodies[0].provider).toEqual({ data_collection: "deny", zdr: true });

    const local = answers("OK");
    await createLocalProvider({ baseUrl: "http://x/v1", defaultModel: "m", fetch: local.fetch }).chat({
      messages: msg,
      noThinking: true,
    });
    expect(local.bodies[0].chat_template_kwargs).toEqual({ enable_thinking: false });

    const plain = answers("OK");
    await createLocalProvider({ baseUrl: "http://x/v1", defaultModel: "m", fetch: plain.fetch }).chat({
      messages: msg,
    });
    expect(plain.bodies[0].chat_template_kwargs).toBeUndefined();
    expect(plain.bodies[0].reasoning).toBeUndefined();
  });

  it("content null with finish_reason length is an error that says so, not an empty answer", async () => {
    const p = createOpenRouterProvider({ apiKey: "k", defaultModel: "m", fetch: thinkingOnly().fetch });
    const e = await p.chat({ messages: msg, maxTokens: 8 }).catch((x) => x);
    expect(e).toBeInstanceOf(ModelNoAnswerError);
    expect(e.message).toBe("The model returned no answer (it ran out of tokens while thinking)");
  });

  it("a metered call with no answer still charges the tokens it spent", async () => {
    const meter = new MemorySpendMeter(new Map([["t1", 1]]));
    const provider = createOpenRouterProvider({ apiKey: "k", defaultModel: "m", fetch: thinkingOnly().fetch });
    await expect(meteredChat({ provider, meter, tenantId: "t1" }, { messages: msg, maxTokens: 8 })).rejects.toThrow(
      ModelNoAnswerError,
    );
    expect(meter.spent.get("t1")).toBeCloseTo(0.00001);
    expect(meter.reserved.get("t1")).toBe(0);
  });
});

describe("streaming", () => {
  const sse = (chunks: unknown[]) =>
    new Response(
      new ReadableStream({
        start(c) {
          const enc = new TextEncoder();
          for (const x of chunks) c.enqueue(enc.encode(`data: ${JSON.stringify(x)}\n\n`));
          c.enqueue(enc.encode("data: [DONE]\n\n"));
          c.close();
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  it("passes answer pieces on as they come and returns the same result as a plain call", async () => {
    const bodies: any[] = [];
    const fetch: FetchLike = async (_u, init) => {
      bodies.push(JSON.parse(String(init.body)));
      return sse([
        { id: "g1", model: "m", choices: [{ delta: { reasoning: "hmm" } }] },
        { id: "g1", model: "m", choices: [{ delta: { content: "The lease " } }] },
        { id: "g1", model: "m", choices: [{ delta: { content: "needs 90 days." }, finish_reason: "stop" }] },
        {
          id: "g1",
          model: "m",
          provider: "P",
          choices: [],
          usage: { prompt_tokens: 5, completion_tokens: 4, cost: 0.002 },
        },
      ]);
    };
    const pieces: string[] = [];
    const r = await createOpenRouterProvider({ apiKey: "k", defaultModel: "m", fetch }).chat({
      messages: msg,
      onDelta: (p) => pieces.push(p),
    });
    expect(bodies[0].stream).toBe(true);
    expect(bodies[0].stream_options).toEqual({ include_usage: true });
    expect(pieces).toEqual(["The lease ", "needs 90 days."]);
    expect(r).toMatchObject({
      text: "The lease needs 90 days.",
      finishReason: "stop",
      provider: "P",
      usage: { promptTokens: 5, completionTokens: 4, costUsd: 0.002 },
    });
  });
  it("a stream that only thinks is the same honest error", async () => {
    const fetch: FetchLike = async () =>
      sse([{ id: "g", choices: [{ delta: { reasoning: "..." }, finish_reason: "length" }] }]);
    await expect(
      createLocalProvider({ baseUrl: "http://x/v1", defaultModel: "m", fetch }).chat({
        messages: msg,
        onDelta: () => {},
      }),
    ).rejects.toThrow(/ran out of tokens while thinking/);
  });
  it("a server that ignores stream: true still delivers the answer once", async () => {
    const pieces: string[] = [];
    const r = await createLocalProvider({ baseUrl: "http://x/v1", defaultModel: "m", fetch: answers("Hi").fetch }).chat(
      {
        messages: msg,
        onDelta: (p) => pieces.push(p),
      },
    );
    expect(r.text).toBe("Hi");
    expect(pieces).toEqual(["Hi"]);
  });
});
