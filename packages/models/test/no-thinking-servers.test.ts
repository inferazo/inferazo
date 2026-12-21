import { beforeEach, describe, expect, it } from "vitest";
import {
  createLocalProvider,
  detectLocalServer,
  type FetchLike,
  forgetDetectedServers,
  ModelNoAnswerError,
  NO_THINKING_RETRY_ROOM,
  stripThinking,
  thinkingFilter,
} from "../src/index";

const msg = [{ role: "user" as const, content: "Ready?" }];
type Kind = "ollama" | "llamacpp" | "vllm" | "lmstudio" | "oldollama" | "deaf";

/**
 * A fake of each local server, behaving as the real one does about thinking:
 *   ollama    stops thinking only for reasoning_effort "none" (measured on Ollama 0.40.21, 17 Dec 2026)
 *   llamacpp  and vllm stop for chat_template_kwargs.enable_thinking false; vllm answers 400 to reasoning_effort "none"
 *   oldollama is an Ollama that answers 400 to reasoning_effort "none"
 *   lmstudio  and deaf honour no switch
 * A thinking answer needs 40 tokens of thought before its 2 tokens of answer.
 */
function fakeServer(kind: Kind) {
  const chats: any[] = [];
  const gets: string[] = [];
  const fetch: FetchLike = async (url, init) => {
    if (init.method === "GET") {
      gets.push(url);
      if (url.endsWith("/api/version")) {
        return kind === "ollama" || kind === "oldollama"
          ? Response.json({ version: "0.40.21" })
          : new Response("404 page not found", { status: 404 });
      }
      if (url.endsWith("/v1/models")) {
        const owner = {
          ollama: "library",
          oldollama: "library",
          llamacpp: "llamacpp",
          vllm: "vllm",
          lmstudio: "organization_owner",
          deaf: "me",
        }[kind];
        return Response.json({ object: "list", data: [{ id: "qwen4", object: "model", owned_by: owner }] });
      }
      return new Response("not found", { status: 404 });
    }
    const b = JSON.parse(String(init.body));
    chats.push(b);
    if ((kind === "vllm" || kind === "oldollama") && b.reasoning_effort === "none") {
      return Response.json({ error: { message: "invalid reasoning_effort" } }, { status: 400 });
    }
    const off =
      kind === "ollama"
        ? b.reasoning_effort === "none"
        : kind === "llamacpp" || kind === "vllm"
          ? b.chat_template_kwargs?.enable_thinking === false
          : false;
    const answered = off || b.max_tokens === undefined || b.max_tokens >= 42;
    return Response.json({
      id: "c1",
      model: b.model,
      choices: [
        {
          message: {
            role: "assistant",
            content: answered ? "OK" : "",
            ...(off ? {} : { reasoning_content: "The user asks me to reply with one word." }),
          },
          finish_reason: answered ? "stop" : "length",
        },
      ],
      usage: { prompt_tokens: 20, completion_tokens: off ? 2 : answered ? 42 : b.max_tokens },
    });
  };
  return { fetch, chats, gets };
}

const ask = (s: ReturnType<typeof fakeServer>, extra?: Record<string, unknown>) =>
  createLocalProvider({ baseUrl: "http://box:1/v1", defaultModel: "qwen4", fetch: s.fetch }).chat({
    messages: msg,
    maxTokens: 32,
    noThinking: true,
    extra,
  });

describe("noThinking on each local server", () => {
  beforeEach(() => forgetDetectedServers());

  it("names the server from /api/version (Ollama) or the model list (llama.cpp, vLLM, LM Studio)", async () => {
    for (const [k, want] of [
      ["ollama", "ollama"],
      ["llamacpp", "llamacpp"],
      ["vllm", "vllm"],
      ["lmstudio", "lmstudio"],
      ["deaf", "unknown"],
    ] as const) {
      forgetDetectedServers();
      expect(await detectLocalServer("http://box:1/v1/", { fetch: fakeServer(k).fetch })).toBe(want);
    }
    const dead: FetchLike = async () => {
      throw new Error("connect ECONNREFUSED");
    };
    forgetDetectedServers();
    expect(await detectLocalServer("http://box:1/v1", { fetch: dead })).toBe("unknown");
  });

  it("Ollama: reasoning_effort none, answered in one call at 32 tokens; the server is asked what it is once", async () => {
    const s = fakeServer("ollama");
    const r = await ask(s);
    expect(r.text).toBe("OK");
    expect(s.chats).toHaveLength(1);
    expect(s.chats[0].reasoning_effort).toBe("none");
    expect(s.chats[0].max_tokens).toBe(32);
    await ask(s);
    expect(s.gets).toEqual(["http://box:1/api/version"]);
  });

  it("llama.cpp and vLLM: the chat-template switch, and no reasoning_effort", async () => {
    for (const k of ["llamacpp", "vllm"] as const) {
      forgetDetectedServers();
      const s = fakeServer(k);
      expect((await ask(s)).text).toBe("OK");
      expect(s.chats).toHaveLength(1);
      expect(s.chats[0].chat_template_kwargs).toEqual({ enable_thinking: false });
      expect(s.chats[0].reasoning_effort).toBeUndefined();
    }
  });

  it("a caller's own chat-template fields are kept beside ours; a call without noThinking is left alone", async () => {
    const s = fakeServer("llamacpp");
    await ask(s, { chat_template_kwargs: { tools_in_user_message: false } });
    expect(s.chats[0].chat_template_kwargs).toEqual({ tools_in_user_message: false, enable_thinking: false });
    const t = fakeServer("ollama");
    await createLocalProvider({ baseUrl: "http://box:1/v1", defaultModel: "qwen4", fetch: t.fetch }).chat({
      messages: msg,
    });
    expect(t.gets).toEqual([]);
    expect(t.chats[0].reasoning_effort).toBeUndefined();
    expect(t.chats[0].chat_template_kwargs).toBeUndefined();
  });

  it("a server that refuses our field with a 400 is asked again without it, and not sent it next time", async () => {
    const s = fakeServer("oldollama");
    const r = await ask(s);
    expect(r.text).toBe("OK");
    // 1: refused. 2: without the field, thinks and runs out at 32. 3: with room.
    expect(s.chats.map((c) => [c.reasoning_effort, c.max_tokens])).toEqual([
      ["none", 32],
      [undefined, 32],
      [undefined, 32 + NO_THINKING_RETRY_ROOM],
    ]);
    await ask(s);
    expect(s.chats[3].reasoning_effort).toBeUndefined();
  });

  it("a server that honours no switch (LM Studio, unknown): one more call with room to think, then the answer", async () => {
    for (const k of ["lmstudio", "deaf"] as const) {
      forgetDetectedServers();
      const s = fakeServer(k);
      const r = await ask(s);
      expect(r.text).toBe("OK");
      expect(s.chats.map((c) => c.max_tokens)).toEqual([32, 32 + NO_THINKING_RETRY_ROOM]);
      expect(s.chats[0].chat_template_kwargs).toEqual({ enable_thinking: false });
    }
  });

  it("a set server kind skips the question; no answer even with room is still an error", async () => {
    const s = fakeServer("ollama");
    await createLocalProvider({ baseUrl: "http://box:1/v1", defaultModel: "q", fetch: s.fetch, server: "ollama" }).chat(
      {
        messages: msg,
        noThinking: true,
      },
    );
    expect(s.gets).toEqual([]);
    expect(s.chats[0].reasoning_effort).toBe("none");
    const never: FetchLike = async (_u, init) =>
      init.method === "GET"
        ? new Response("", { status: 404 })
        : Response.json({ choices: [{ message: { content: null }, finish_reason: "length" }], usage: {} });
    const e = await createLocalProvider({ baseUrl: "http://other:1/v1", defaultModel: "q", fetch: never })
      .chat({ messages: msg, maxTokens: 8, noThinking: true })
      .catch((x) => x);
    expect(e).toBeInstanceOf(ModelNoAnswerError);
  });
});

describe("thinking never reaches the answer", () => {
  beforeEach(() => forgetDetectedServers());

  it("stripThinking", () => {
    expect(stripThinking("OK")).toBe("OK");
    expect(stripThinking("<think>The user asks…</think>\n\nOK")).toBe("OK");
    expect(stripThinking("The user asks…\n</think>\n\nOK")).toBe("OK");
    expect(stripThinking("<think>cut off while thin")).toBe("");
    expect(stripThinking("<think>a</think>One<think>b</think> two")).toBe("Onetwo");
    expect(stripThinking("I think> this is fine")).toBe("I think> this is fine");
  });

  it("content with a <think> block comes back clean; an unclosed block cut off at the limit is no answer", async () => {
    const inline =
      (content: string, finish: string): FetchLike =>
      async (_u, init) =>
        init.method === "GET"
          ? new Response("", { status: 404 })
          : Response.json({ model: "q", choices: [{ message: { content }, finish_reason: finish }], usage: {} });
    const p = (f: FetchLike) => createLocalProvider({ baseUrl: "http://x/v1", defaultModel: "q", fetch: f });
    expect((await p(inline("<think>hmm</think>\nOK", "stop")).chat({ messages: msg })).text).toBe("OK");
    const e = await p(inline("<think>The user", "length"))
      .chat({ messages: msg })
      .catch((x) => x);
    expect(e).toBeInstanceOf(ModelNoAnswerError);
  });

  it("a streamed answer: the thinking block is dropped even when its tags are split across pieces", async () => {
    const run = (pieces: string[]) => {
      const out: string[] = [];
      const f = thinkingFilter((p) => out.push(p));
      for (const p of pieces) f.push(p);
      f.end();
      return out.join("");
    };
    expect(run(["<th", "ink>The user", " asks</thi", "nk>\n\nO", "K"])).toBe("OK");
    expect(run(["Hello", " <b>world</b>"])).toBe("Hello <b>world</b>");
    expect(run(["<", "table>"])).toBe("<table>");
    expect(run(["<thi"])).toBe("<thi");
    expect(run(["<think>never closed"])).toBe("");

    const sse = ["<think>", "plan", "</think>", "O", "K"]
      .map((c) => `data: ${JSON.stringify({ model: "q", choices: [{ delta: { content: c } }] })}\n\n`)
      .join("");
    const fetch: FetchLike = async () =>
      new Response(`${sse}data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    const seen: string[] = [];
    const r = await createLocalProvider({ baseUrl: "http://x/v1", defaultModel: "q", fetch }).chat({
      messages: msg,
      onDelta: (p) => seen.push(p),
    });
    expect(r.text).toBe("OK");
    expect(seen.join("")).toBe("OK");
  });
});
