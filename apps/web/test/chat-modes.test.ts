import type { ChatMessage, ChatResult } from "@inferazo/models";
import type { SearchHit } from "@inferazo/rag";
import { describe, expect, it, vi } from "vitest";
import {
  type AnswerDeps,
  answer,
  boundedHistory,
  buildGeneralMessages,
  GENERAL_SYSTEM,
  isChatMode,
  needsGeneral,
} from "../lib/server/chat-modes";

const hit = (text: string) =>
  ({
    id: "p1",
    tenant_id: "t1",
    document_id: "d1",
    filename: "lease.pdf",
    page: 1,
    chunk_index: 0,
    text,
    score: 0.8,
  }) as unknown as SearchHit;

const result = (text: string): ChatResult => ({
  text,
  model: "m",
  usage: { promptTokens: 1, completionTokens: 1, costUsd: 0 },
});

function deps(hits: SearchHit[], replies: string[]) {
  const chat = vi.fn(async (_m: ChatMessage[]) => result(replies.shift() ?? ""));
  const retrieve = vi.fn(async () => hits);
  return { retrieve, chat } satisfies AnswerDeps;
}

describe("chat modes", () => {
  it("general never retrieves and sends the general system prompt with the conversation", async () => {
    const d = deps([hit("Notice is 90 days.")], ["Hello! Here is a plan."]);
    const history: ChatMessage[] = [
      { role: "user", content: "Hi" },
      { role: "assistant", content: "Hello" },
    ];
    const a = await answer("general", "Draft a plan", history, d, 700);
    expect(d.retrieve).not.toHaveBeenCalled();
    expect(a).toMatchObject({ kind: "general", content: "Hello! Here is a plan.", citations: [], sourcesFound: 0 });
    const sent = d.chat.mock.calls[0]?.[0] ?? [];
    expect(sent[0]).toEqual({ role: "system", content: GENERAL_SYSTEM });
    expect(sent.slice(1)).toEqual([...history, { role: "user", content: "Draft a plan" }]);
    expect(JSON.stringify(sent)).not.toContain("Sources:");
  });

  it("documents answers with citations from the passages", async () => {
    const d = deps([hit("Notice is 90 days.")], ["Notice is 90 days [1]."]);
    const a = await answer("documents", "Notice?", [], d, 700);
    expect(d.retrieve).toHaveBeenCalledOnce();
    expect(a.kind).toBe("documents");
    expect(a.citations).toMatchObject([{ n: 1, filename: "lease.pdf" }]);
  });

  it("documents refuses without a model call when nothing is found, and never falls back to general", async () => {
    const none = deps([], []);
    expect(await answer("documents", "Weather?", [], none, 700)).toMatchObject({
      content: "not in the documents",
      results: [],
    });
    expect(none.chat).not.toHaveBeenCalled();
    const refused = deps([hit("Unrelated.")], ["not in the documents"]);
    const a = await answer("documents", "Weather?", [], refused, 700);
    expect(a).toMatchObject({ kind: "documents", content: "not in the documents" });
    expect(refused.chat).toHaveBeenCalledOnce();
  });

  it("documents first: a cited answer when the documents cover it", async () => {
    const d = deps([hit("Notice is 90 days.")], ["Notice is 90 days [1]."]);
    const a = await answer("documents_first", "Notice?", [], d, 700);
    expect(a.kind).toBe("documents");
    expect(d.chat).toHaveBeenCalledOnce();
  });

  it("documents first: a labelled general answer when nothing is found or the model refuses", async () => {
    const none = deps([], ["Paris."]);
    expect(await answer("documents_first", "Capital of France?", [], none, 700)).toMatchObject({
      kind: "general_fallback",
      content: "Paris.",
      citations: [],
    });
    const refused = deps([hit("Unrelated.")], ["not in the documents", "Paris."]);
    const a = await answer("documents_first", "Capital of France?", [], refused, 700);
    expect(a).toMatchObject({ kind: "general_fallback", content: "Paris.", sourcesFound: 1 });
    expect(a.results).toHaveLength(2); // both calls are metered and logged
    expect(refused.chat.mock.calls[1]?.[0][0]).toEqual({ role: "system", content: GENERAL_SYSTEM });
  });

  it("bounds general history by message count and characters, starting on a question", () => {
    const h: ChatMessage[] = Array.from({ length: 30 }, (_, i) => ({
      role: i % 2 ? "assistant" : "user",
      content: `m${i}`,
    }));
    const b = boundedHistory(h);
    expect(b.length).toBeLessThanOrEqual(12);
    expect(b[0]?.role).toBe("user");
    expect(b.at(-1)?.content).toBe("m29");
    const long: ChatMessage[] = [
      { role: "user", content: "x".repeat(15_000) },
      { role: "assistant", content: "y".repeat(2_000) },
      { role: "user", content: "short" },
      { role: "assistant", content: "ok" },
    ];
    expect(boundedHistory(long).map((m) => m.content)).toEqual(["short", "ok"]);
    expect(buildGeneralMessages("q", []).map((m) => m.role)).toEqual(["system", "user"]);
  });

  it("knows the modes and which need general chat allowed", () => {
    expect(isChatMode("documents_first")).toBe(true);
    expect(isChatMode("web")).toBe(false);
    expect(needsGeneral("documents")).toBe(false);
    expect(needsGeneral("general")).toBe(true);
    expect(needsGeneral("documents_first")).toBe(true);
  });
});
