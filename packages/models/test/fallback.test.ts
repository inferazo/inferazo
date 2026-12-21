import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type ChatResult,
  chatWithFallback,
  createLocalProvider,
  fallbackNote,
  fallbackReason,
  ModelCallError,
  ModelNoAnswerError,
  SpendCapReachedError,
} from "../src/index";

const ok = (model: string, text = "hi"): ChatResult => ({
  text,
  model,
  usage: { promptTokens: 1, completionTokens: 1, costUsd: null },
});
const describeT = (t: string) => ({ model: t });

describe("fallbackReason", () => {
  it("switches on timeouts, unreachable servers, 5xx, 429 and empty answers only", () => {
    expect(fallbackReason(new ModelCallError("Model server unreachable: This operation was aborted"))).toBe("timeout");
    expect(fallbackReason(new ModelCallError("Model server unreachable: ECONNREFUSED"))).toBe("unreachable");
    expect(fallbackReason(new ModelCallError("x", 503))).toBe("server_error");
    expect(fallbackReason(new ModelCallError("x", 429))).toBe("rate_limited");
    expect(fallbackReason(new ModelNoAnswerError(ok("m", "")))).toBe("empty_answer");
    expect(fallbackReason(new ModelCallError("bad request", 400))).toBeNull();
    expect(fallbackReason(new ModelCallError("no key", 401))).toBeNull();
    expect(fallbackReason(new SpendCapReachedError(1, 1))).toBeNull();
    expect(fallbackReason(new Error("other"))).toBeNull();
  });
});

describe("chatWithFallback", () => {
  it("returns the first answer when the main model answers", async () => {
    const out = await chatWithFallback(["a", "b"], async (t) => ok(t), { describe: describeT });
    expect(out.result.model).toBe("a");
    expect(out.skipped).toEqual([]);
    expect(fallbackNote(out.result.model, out.skipped)).toBeNull();
  });

  it("tries the next model on 5xx, 429 and empty answers, in order, and says which one answered", async () => {
    const seen: string[] = [];
    const switches: string[] = [];
    const out = await chatWithFallback(
      ["a", "b", "c", "d"],
      async (t) => {
        seen.push(t);
        if (t === "a") throw new ModelCallError("down", 502);
        if (t === "b") throw new ModelCallError("busy", 429);
        if (t === "c") return ok(t, "   ");
        return ok(t, "answer");
      },
      { describe: describeT, onSwitch: (from) => switches.push(from.model) },
    );
    expect(seen).toEqual(["a", "b", "c", "d"]);
    expect(switches).toEqual(["a", "b", "c"]);
    expect(out.result.text).toBe("answer");
    expect(out.index).toBe(3);
    expect(out.skipped.map((s) => s.reason)).toEqual(["server_error", "rate_limited", "empty_answer"]);
    expect(fallbackNote("d", out.skipped)).toBe(
      "Answered by the backup model d (a had a server error; b was busy (rate limited); c gave an empty answer).",
    );
  });

  it("does not switch on a refusal the next model would get too, or the spend cap", async () => {
    let calls = 0;
    await expect(
      chatWithFallback(
        ["a", "b"],
        async () => {
          calls++;
          throw new ModelCallError("bad", 400);
        },
        { describe: describeT },
      ),
    ).rejects.toThrow("bad");
    await expect(
      chatWithFallback(
        ["a", "b"],
        async () => {
          calls++;
          throw new SpendCapReachedError(2, 2);
        },
        { describe: describeT },
      ),
    ).rejects.toBeInstanceOf(SpendCapReachedError);
    expect(calls).toBe(2);
  });

  it("does not switch after the person pressed Stop", async () => {
    const ac = new AbortController();
    ac.abort();
    let calls = 0;
    await expect(
      chatWithFallback(
        ["a", "b"],
        async () => {
          calls++;
          throw new ModelCallError("Model server unreachable: aborted");
        },
        { describe: describeT, signal: ac.signal },
      ),
    ).rejects.toThrow();
    expect(calls).toBe(1);
  });

  it("throws the last model's failure; an empty last answer is handed back", async () => {
    await expect(
      chatWithFallback(
        ["a", "b"],
        async (t) => {
          throw new ModelCallError(`${t} down`, 500);
        },
        { describe: describeT },
      ),
    ).rejects.toThrow("b down");
    const out = await chatWithFallback(["a"], async (t) => ok(t, ""), { describe: describeT });
    expect(out.result.text).toBe("");
  });
});

describe("chatWithFallback with real HTTP servers", () => {
  let broken: http.Server;
  let good: http.Server;
  const url = (s: http.Server) => `http://127.0.0.1:${(s.address() as AddressInfo).port}/v1`;
  beforeAll(async () => {
    broken = http.createServer((_req, res) => {
      res.writeHead(503, { "content-type": "application/json" });
      res.end('{"error":"overloaded"}');
    });
    good = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => {
        raw += c;
      });
      req.on("end", () => {
        const body = JSON.parse(raw);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            model: body.model,
            choices: [{ message: { content: "from backup" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 3, completion_tokens: 2 },
          }),
        );
      });
    });
    await Promise.all([broken, good].map((s) => new Promise<void>((r) => s.listen(0, "127.0.0.1", r))));
  });
  afterAll(async () => {
    await Promise.all([broken, good].map((s) => new Promise((r) => s.close(r))));
  });

  it("a 503 from the main server falls back to the second one", async () => {
    const targets = [
      createLocalProvider({ baseUrl: url(broken), defaultModel: "main" }),
      createLocalProvider({ baseUrl: url(good), defaultModel: "backup" }),
    ];
    const out = await chatWithFallback(targets, (p) => p.chat({ messages: [{ role: "user", content: "q" }] }), {
      describe: (p) => ({ model: p.defaultModel }),
    });
    expect(out.result.text).toBe("from backup");
    expect(out.result.model).toBe("backup");
    expect(out.skipped).toEqual([{ model: "main", reason: "server_error" }]);
  });
});
