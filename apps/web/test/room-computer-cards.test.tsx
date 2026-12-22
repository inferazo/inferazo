// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { click, flush, render } from "./dom";

/**
 * A bot that uses its computer from a shared room (a hand-off from Lead, or an @mention) writes its computer cards into
 * that room (lib/server/computer-chat.ts). The room page drew none of them: the live check on 22 Dec 2026 showed empty
 * bubbles for the status and result, and "Before I go on I need your OK" with no Approve button, so the step could not
 * be approved from the room.
 */
const pushed: string[] = [];
vi.mock("next/navigation", () => ({
  useParams: () => ({ room: "research" }),
  useRouter: () => ({ push: (to: string) => pushed.push(to), replace: () => {} }),
  usePathname: () => "/ask/bots/room/research",
}));
vi.mock("next/link", () => ({ default: (p: any) => <a href={p.href}>{p.children}</a> }));

class FakeEventSource {
  onerror: (() => void) | null = null;
  addEventListener() {}
  close() {}
}

const msg = (seq: number, over: Record<string, unknown>) => ({
  seq,
  id: `m${seq}`,
  authorType: "bot",
  authorId: "scout",
  authorName: "Scout",
  body: "",
  state: null,
  activity: null,
  attachments: null,
  approvalId: null,
  formId: null,
  replyTo: null,
  check: null,
  createdAt: "2026-12-22T02:45:00.000Z",
  ...over,
});

type Call = { url: string; method: string; body: any };
function mockFetch(routes: Record<string, (c: Call) => unknown>) {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const c = { url, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null };
      calls.push(c);
      const key = Object.keys(routes).find((k) => `${c.method} ${url}`.startsWith(k));
      const out = key ? routes[key]!(c) : {};
      return new Response(JSON.stringify(out), { status: 200, headers: { "content-type": "application/json" } });
    }),
  );
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
  pushed.length = 0;
});

describe("a bot's computer cards in a room", () => {
  it("hides the finished status line, shows the result card, and approves the step from the room", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    const calls = mockFetch({
      "GET /api/bots/rooms/research/messages": () => ({
        bots: [{ id: "scout", name: "Scout" }],
        me: { id: "u1", admin: true },
        approvals: [],
        forms: [],
        messages: [
          msg(1, { attachments: [{ type: "computer", kind: "status", sessionId: "s0", done: true }] }),
          msg(2, {
            body: "The form was filled in.",
            attachments: [{ type: "computer", kind: "result", sessionId: "s0" }],
          }),
          msg(3, {
            body: 'Before I go on I need your OK: Click button "Submit order" on httpbin.org.',
            attachments: [{ type: "computer", kind: "approval", sessionId: "s1", approvalId: "a1" }],
          }),
        ],
      }),
      "GET /api/bots/rooms": () => ({ rooms: [{ id: "r1", slug: "research", title: "research", botIds: ["scout"] }] }),
      "GET /api/computer-sessions/s0": () => ({
        id: "s0",
        status: "done",
        active: false,
        needs: null,
        approval: null,
        recording: "/api/computer-sessions/s0/recording",
        downloads: [],
        canSave: true,
        filesUntil: null,
      }),
      "GET /api/computer-sessions/s1": () => ({
        id: "s1",
        status: "waiting_approval",
        active: true,
        needs: null,
        approval: { id: "a1", tool: "pc__click", summary: "Submit order" },
        recording: null,
        downloads: [],
        canSave: true,
        filesUntil: null,
      }),
      "GET /api/gateway/approvals/a1": () => ({
        approval: {
          id: "a1",
          status: "pending",
          who: "Scout",
          step: 'Click button "Submit order" on httpbin.org',
          reason: "Sends data out",
          argsSummary: "",
        },
      }),
      "POST /api/gateway/approvals/a1": () => ({ status: "approved" }),
    });
    const BotRoom = (await import("../app/(app)/ask/bots/room/[room]/page")).default;
    const { el, unmount } = await render(<BotRoom />);
    for (let i = 0; i < 4; i++) await flush();

    // the finished status line is gone (it was an empty bubble), the result keeps its recording
    expect(el.querySelector("#m-m1")).toBeNull();
    const inM2 = (t: string) => [...el.querySelectorAll("#m-m2 button")].find((b) => b.textContent?.includes(t));
    expect(inM2("Watch the recording")).toBeTruthy();
    // rooms have no computer panel: "Bot's computer" opens the bot's own chat with its screen showing
    await click(inM2("Bot's computer")!);
    expect(pushed).toEqual(["/ask/bots/dm/scout?computer=1"]);
    // the step can be approved right here
    expect(el.textContent).toContain('Click button "Submit order" on httpbin.org');
    const approve = [...el.querySelectorAll("#m-m3 button")].find((b) => b.textContent === "Approve");
    expect(approve).toBeTruthy();
    await click(approve!);
    await flush();
    expect(calls.find((c) => c.method === "POST" && c.url === "/api/gateway/approvals/a1")?.body).toEqual({
      decision: "approve",
    });
    unmount();
  });
});
