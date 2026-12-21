import { describe, expect, it } from "vitest";
import { ASK_TABS, parseTab, tabFromPath, tabHref, tabKeyTarget } from "../lib/ask-tabs";
import {
  answer,
  buildCodeMessages,
  CODE_SYSTEM,
  citedSentences,
  EXCERPT_CHARS,
  excerptAround,
} from "../lib/server/chat-modes";
import { chatTitle, cleanTitle, hideDeletedSources } from "../lib/server/chats";

describe("Ask tabs", () => {
  it("parses ?tab= and falls back to Chat", () => {
    expect(parseTab("code")).toBe("code");
    expect(parseTab("VOICE")).toBe("voice");
    expect(parseTab("images")).toBe("images");
    expect(parseTab("media")).toBe("images");
    expect(parseTab("scribe")).toBe("scribe");
    expect(parseTab(["code", "voice"])).toBe("code");
    expect(parseTab(null)).toBe("chat");
    expect(parseTab("<script>")).toBe("chat");
  });
  it("has the agreed order and each tab its own address", () => {
    expect(ASK_TABS.map((t) => t.key)).toEqual([
      "chat",
      "bots",
      "scribe",
      "voice",
      "images",
      "create",
      "library",
      "data",
      "code",
    ]);
    expect(tabFromPath("/ask")).toBe("chat");
    expect(tabFromPath("/ask/bots/routines")).toBe("bots");
    // Ask → Computers was removed: a bot uses its computer from its chat (Bots).
    expect(tabFromPath("/ask/computers")).toBe("bots");
    expect(parseTab("computers")).toBe("bots");
    expect(tabHref("images")).toBe("/ask/images");
    expect(tabFromPath("/ask/data")).toBe("data");
    expect(parseTab("sql")).toBe("data");
    expect(tabHref(parseTab("routines"))).toBe("/ask/bots");
  });
  it("moves with arrow keys and wraps", () => {
    expect(tabKeyTarget("chat", "ArrowRight")).toBe("bots");
    expect(tabKeyTarget("chat", "ArrowLeft")).toBe("code");
    expect(tabKeyTarget("voice", "Home")).toBe("chat");
    expect(tabKeyTarget("chat", "End")).toBe("code");
    expect(tabKeyTarget("chat", "a")).toBeNull();
  });
});

describe("citation excerpts", () => {
  const filler = "The landlord keeps the common areas clean and lit at all times of the day. ".repeat(6);
  const passage = `${filler}The tenant must give 90 days written notice before leaving the premises. ${filler}`;
  it("centres on the sentence the answer cites", () => {
    const cited = citedSentences("You must give 90 days written notice [1]. Rent is due monthly [2].", 1);
    expect(cited).toContain("90 days");
    expect(cited).not.toContain("Rent");
    const ex = excerptAround(passage, cited);
    expect(ex).toContain("The tenant must give 90 days written notice before leaving the premises.");
    expect(ex.length).toBeLessThanOrEqual(EXCERPT_CHARS + 2);
    expect(ex.startsWith("…")).toBe(true);
    expect(ex.endsWith("…")).toBe(true);
  });
  it("keeps short passages whole and falls back to the start", () => {
    expect(excerptAround("Short passage.", "anything")).toBe("Short passage.");
    const ex = excerptAround(passage, "");
    expect(ex.startsWith("The landlord")).toBe(true);
    expect(ex.endsWith("…")).toBe(true);
  });
  it("is used for document answers", async () => {
    const r = await answer(
      "documents",
      "notice?",
      [],
      {
        retrieve: async () => [
          { document_id: "d1", filename: "lease.pdf", page: 2, chunk_index: 0, text: passage, score: 0.9 } as never,
        ],
        chat: async () => ({
          text: "The tenant must give 90 days written notice [1].",
          model: "m",
          usage: { promptTokens: 1, completionTokens: 1, costUsd: 0 },
        }),
      },
      700,
    );
    expect(r.citations[0]?.snippet).toContain("90 days written notice before leaving");
  });
});

describe("code chats", () => {
  it("use the coding prompt, never retrieve, and keep more of the conversation", async () => {
    const msgs = buildCodeMessages("fix this", [
      { role: "user", content: "x".repeat(20_000) },
      { role: "assistant", content: "ok" },
    ]);
    expect(msgs[0]).toEqual({ role: "system", content: CODE_SYSTEM });
    expect(CODE_SYSTEM).toMatch(/fenced markdown code block/);
    expect(msgs).toHaveLength(4);
    let retrieved = false;
    const r = await answer(
      "code",
      "fix this",
      [],
      {
        retrieve: async () => {
          retrieved = true;
          return [];
        },
        chat: async (m, o) => {
          expect(m[0]?.content).toBe(CODE_SYSTEM);
          expect(o.maxTokens).toBe(2000);
          return {
            text: "```py\nprint(1)\n```",
            model: "m",
            usage: { promptTokens: 1, completionTokens: 1, costUsd: 0 },
          };
        },
      },
      700,
    );
    expect(retrieved).toBe(false);
    expect(r.kind).toBe("code");
    expect(r.results).toHaveLength(1);
  });
});

describe("chats", () => {
  it("titles from the first line and cleans renames", () => {
    expect(chatTitle("\n  def f(x):\n    return x")).toBe("def f(x):");
    expect(cleanTitle("  Lease   questions \n ")).toBe("Lease questions");
    expect(cleanTitle("x".repeat(200))).toHaveLength(80);
    expect(cleanTitle(undefined)).toBe("");
  });
  it("hides the text of deleted sources", () => {
    const rows = [
      {
        id: "m1",
        citations: [
          { n: 1, documentId: "gone", filename: "a.pdf", page: 1, chunkIndex: 0, snippet: "secret text" },
          { n: 2, documentId: "kept", filename: "b.pdf", page: 1, chunkIndex: 0, snippet: "kept text" },
        ],
      },
    ];
    const out = hideDeletedSources(rows, new Set(["kept"]));
    expect(out[0]?.citations[0]).toMatchObject({ snippet: "", deleted: true, filename: "a.pdf" });
    expect(out[0]?.citations[1]).toMatchObject({ snippet: "kept text" });
    expect(JSON.stringify(out)).not.toContain("secret text");
  });
});
