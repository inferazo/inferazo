// @vitest-environment happy-dom
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AnswerMarkdown } from "../lib/answer-markdown";
import { upsertBot } from "../lib/bots-ui";
import { postSse } from "../lib/client";
import { applyMention, canDelete, mentionMatches, mentionQuery, mergeMessages, reconcile } from "../lib/room-messages";
import { click, flush, render, type } from "./dom";

vi.mock("@/lib/mode-context", () => ({ useMode: () => ({ mode: "saas" }), WhereItRuns: () => null }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => {}, replace: () => {} }),
  usePathname: () => "/ask/bots/manage",
}));

const m = (id: string, seq: number, body = id) => ({ id, seq, body });

describe("chat room messages", () => {
  it("a streaming reply keeps its place as it changes; new messages go last", () => {
    const cur = [m("a", 1), m("bot", 2, ""), m("c", 3)];
    const next = mergeMessages(cur, [m("bot", 7, "Hello wor"), m("d", 8)]);
    expect(next.map((x) => [x.id, x.body])).toEqual([
      ["a", "a"],
      ["bot", "Hello wor"],
      ["c", "c"],
      ["d", "d"],
    ]);
  });
  it("a refresh drops messages someone deleted and keeps older ones outside the window", () => {
    const cur = [m("old", 1), m("a", 5), m("gone", 6), m("b", 7)];
    expect(reconcile(cur, [m("a", 5), m("b", 7)]).map((x) => x.id)).toEqual(["old", "a", "b"]);
    expect(reconcile([m("a", 1)], [])).toEqual([]);
  });
  it("Delete shows where the server allows it", () => {
    expect(canDelete({ authorType: "user", authorId: "u1" }, { id: "u1", admin: false })).toBe(true);
    expect(canDelete({ authorType: "user", authorId: "u2" }, { id: "u1", admin: false })).toBe(false);
    expect(canDelete({ authorType: "bot", authorId: "b" }, { id: "u1", admin: false })).toBe(false);
    expect(canDelete({ authorType: "bot", authorId: "b" }, { id: "u1", admin: true })).toBe(true);
    expect(canDelete({ authorType: "user", authorId: "u1" }, null)).toBe(false);
  });
  it("the @ picker: what is being typed, which bots match, and the text after picking", () => {
    expect(mentionQuery("hi @ki")).toBe("ki");
    expect(mentionQuery("@")).toBe("");
    expect(mentionQuery("mail me at a@b")).toBeNull();
    expect(mentionQuery("no mention")).toBeNull();
    const bots = [{ name: "kimi" }, { name: "Deadline Watch" }, { name: "Ask Kim" }];
    expect(mentionMatches("ki", bots).map((b) => b.name)).toEqual(["kimi", "Ask Kim"]);
    expect(mentionMatches("", bots)).toHaveLength(3);
    expect(applyMention("hi @ki", 6, "kimi")).toEqual({ text: "hi @kimi ", caret: 9 });
  });
  it("messages render as safe markdown: lists and bold, no raw HTML, safe links", () => {
    const html = renderToStaticMarkup(
      <AnswerMarkdown
        text={
          "- **Draft posts** — weekly\n\n<script>alert(1)</script><img src=x onerror=alert(1)>\n\n[x](javascript:alert(1)) [site](https://example.com)"
        }
      />,
    );
    expect(html).toContain("<li><strong>Draft posts</strong> — weekly</li>");
    expect(html).not.toContain("<script");
    expect(html).not.toContain("onerror");
    expect(html).not.toContain("javascript:");
    expect(html).toContain('href="https://example.com" target="_blank" rel="noopener noreferrer"');
  });
});

describe("server-sent events from a POST", () => {
  it("reads events split across chunks", async () => {
    const enc = new TextEncoder();
    const body = new ReadableStream({
      start(c) {
        c.enqueue(enc.encode('event: delta\ndata: {"text":"The le'));
        c.enqueue(enc.encode('ase"}\n\nevent: delta\ndata: {"text":" is"}\n\n'));
        c.enqueue(enc.encode('event: done\ndata: {"chatId":"c1"}\n\n'));
        c.close();
      },
    });
    const seen: [string, unknown][] = [];
    await postSse("/api/ask", { q: 1 }, (e, d) => seen.push([e, d]), {
      fetch: (async () => new Response(body, { headers: { "content-type": "text/event-stream" } })) as any,
    });
    expect(seen).toEqual([
      ["delta", { text: "The lease" }],
      ["delta", { text: " is" }],
      ["done", { chatId: "c1" }],
    ]);
  });
  it("a JSON error before the stream throws its message", async () => {
    await expect(
      postSse("/api/ask", {}, () => {}, {
        fetch: (async () => Response.json({ error: "Ask a question" }, { status: 400 })) as any,
      }),
    ).rejects.toThrow("Ask a question");
  });
});

describe("Bots list after Save bot", () => {
  it("upsertBot adds a new bot in name order and replaces a saved one", () => {
    const list = [
      { id: "1", name: "Alpha", waiting: 2, routines: [], lastRun: null },
      { id: "3", name: "Zed", waiting: 0, routines: [], lastRun: null },
    ];
    const added = upsertBot(list, { id: "2", name: "Kimi" });
    expect(added.map((b) => b.name)).toEqual(["Alpha", "Kimi", "Zed"]);
    expect(added[1]).toMatchObject({ waiting: 0, routines: [], lastRun: null });
    expect(upsertBot(list, { id: "1", name: "Alpha" })[0]!.waiting).toBe(2);
  });

  let cleanup: (() => void) | undefined;
  afterEach(() => {
    cleanup?.();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("the new bot shows at once, even when an older list refresh answers after the save", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const saved = {
      id: "b1",
      name: "kimi",
      instructions: "Help the office.",
      model: null,
      scopes: { workspace: "read" },
      approvalEffects: ["send", "submit", "buy", "delete"],
      sendCapPerDay: 20,
      maxMinutes: 10,
      maxToolCalls: 40,
      enabled: true,
    };
    let list: unknown[] = [];
    let slowList: ((r: Response) => void) | null = null;
    let holdNext = false;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (url === "/api/bots" && init?.method === "POST") {
        list = [{ ...saved, waiting: 0, routines: [], lastRun: null }];
        return Response.json({ bot: saved }, { status: 201 });
      }
      if (url === "/api/bots") {
        const body = { bots: list, tools: [], canEdit: true, canCreate: true };
        if (holdNext) {
          holdNext = false;
          // The 10 s refresh that started before Save answers late, with the old (empty) list.
          const stale = Response.json({ bots: [], tools: [], canEdit: true, canCreate: true });
          return new Promise<Response>((res) => {
            slowList = () => res(stale);
          });
        }
        return Response.json(body);
      }
      if (url === "/api/bots/approvals") return Response.json({ approvals: [] });
      if (url.startsWith("/api/bots/")) return Response.json({ runs: [], bot: saved });
      return Response.json({});
    });
    const { default: Bots } = await import("../app/(app)/ask/bots/manage/page");
    const r = await render(<Bots />);
    cleanup = r.unmount;
    await flush();
    expect(r.el.textContent).toContain("No bots yet");
    // The periodic refresh starts and hangs.
    holdNext = true;
    vi.advanceTimersByTime(10_000);
    await flush();
    // New Bot is the dialog now (rendered on document.body); Create saves the bot and its picture.
    const newBtn = [...r.el.querySelectorAll("button")].find((b) => b.textContent?.trim() === "New Bot")!;
    await click(newBtn);
    await type(document.body.querySelector<HTMLInputElement>("#nb-name")!, "kimi");
    await act(async () => {
      document.body
        .querySelector(".gm-newbot form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush();
    const names = () => [...r.el.querySelectorAll("tbody tr td b")].map((b) => b.textContent);
    expect(names()).toContain("kimi");
    // The stale refresh lands afterwards and must not take the bot away.
    (slowList as unknown as () => void)?.();
    await flush();
    expect(names()).toContain("kimi");
  });
});
