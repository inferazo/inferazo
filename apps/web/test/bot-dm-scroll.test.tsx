// @vitest-environment happy-dom
import { act, useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BotPage } from "../app/(app)/ask/bots/bot/bot-page";
import { useStickToBottom } from "../lib/stick-to-bottom";
import { click, flush, render } from "./dom";

vi.mock("next/link", () => ({ default: (p: any) => <a href={p.href}>{p.children}</a> }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push() {}, replace() {}, refresh() {} }),
  usePathname: () => "/ask/bots/dm/b1",
  useSearchParams: () => new URLSearchParams(),
}));

/**
 * happy-dom does no layout, so the window's scroller is faked: a document `height` px tall in a 940 px window, with
 * scrollTop clamped the way a browser clamps it, and ResizeObservers fired by hand when the "content" grows.
 */
const VIEW = 940;
let height = 0;
let top = 0;
let observers: (() => void)[] = [];
function fakeLayout() {
  height = 0;
  top = 0;
  observers = [];
  const el = document.documentElement;
  Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => height });
  Object.defineProperty(el, "clientHeight", { configurable: true, get: () => VIEW });
  Object.defineProperty(el, "scrollTop", {
    configurable: true,
    get: () => top,
    set: (v: number) => {
      top = Math.max(0, Math.min(v, Math.max(0, height - VIEW)));
    },
  });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: VIEW });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      cb: () => void;
      constructor(cb: () => void) {
        this.cb = cb;
        observers.push(() => this.cb());
      }
      observe() {}
      disconnect() {
        observers = observers.filter((o) => o !== this.cb);
      }
    },
  );
}
/** The page grows (a link chip, a recording, a picture loads) and the observers see it. */
async function grow(to: number) {
  height = to;
  await act(async () => {
    for (const o of observers) o();
  });
}
/** The person scrolls the window to `to`. */
async function scrollTo(to: number) {
  document.documentElement.scrollTop = to;
  await act(async () => {
    window.dispatchEvent(new Event("scroll"));
  });
}

function Harness({ ready, startPinned = true }: { ready: boolean; startPinned?: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const { away, toBottom } = useStickToBottom(box, ready, startPinned);
  return (
    <div ref={box}>
      {away && (
        <button type="button" onClick={toBottom}>
          Jump
        </button>
      )}
    </div>
  );
}

beforeEach(fakeLayout);
afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("a conversation opens at its newest message", () => {
  it("lands at the bottom and stays there while messages grow after the first paint", async () => {
    height = 1200;
    const { root } = await render(<Harness ready={false} />);
    expect(top).toBe(0); // nothing moves before the history is in
    await act(async () => root.render(<Harness ready />));
    expect(top).toBe(1200 - VIEW);
    // The bug: 1,565 px of content in a 940 px window left the page at 288 of 625. Growth keeps it pinned.
    await grow(1565);
    expect(top).toBe(625);
    await grow(1900);
    expect(top).toBe(1900 - VIEW);
  });

  it("stops following once the person scrolls up, shows Jump to latest, and pins again at the end", async () => {
    height = 1565;
    const { el } = await render(<Harness ready />);
    expect(top).toBe(625);
    await scrollTo(300);
    expect(el.querySelector("button")?.textContent).toBe("Jump");
    await grow(1800);
    expect(top).toBe(300); // left where they are reading
    await click(el.querySelector("button")!);
    expect(top).toBe(1800 - VIEW);
    expect(el.querySelector("button")).toBeNull();
    await grow(2000);
    expect(top).toBe(2000 - VIEW);
    // Scrolling back down to the end by hand pins it as well.
    await scrollTo(100);
    await scrollTo(2000 - VIEW - 20);
    expect(el.querySelector("button")).toBeNull();
    await grow(2100);
    expect(top).toBe(2100 - VIEW);
  });

  it("a wheel flick upwards unpins before its scroll lands; shrinking content does not", async () => {
    height = 1565;
    await render(<Harness ready />);
    // A status line disappears: the browser clamps scrollTop down, still at the end.
    height = 1500;
    document.documentElement.scrollTop = top;
    await act(async () => {
      window.dispatchEvent(new Event("scroll"));
    });
    await grow(1700);
    expect(top).toBe(1700 - VIEW);
    await act(async () => {
      window.dispatchEvent(new WheelEvent("wheel", { deltaY: -40 }));
    });
    await grow(1900);
    expect(top).toBe(1700 - VIEW);
  });

  it("leaves the scroll alone when a ?m= link points at an older message", async () => {
    height = 1565;
    await render(<Harness ready startPinned={false} />);
    expect(top).toBe(0);
    await grow(1800);
    expect(top).toBe(0);
  });
});

describe("a bot's page while its history loads", () => {
  const info = {
    bot: { id: "b1", name: "Deadline Watch", enabled: true, instructions: "Watches deadlines.", avatar: null },
    room: { slug: "dm-b1", title: "Deadline Watch" },
    prefs: {},
    readOnly: false,
    person: null,
    canEdit: false,
    others: [],
  };
  const msg = (seq: number) => ({
    id: `m${seq}`,
    seq,
    authorType: seq % 2 ? "user" : "bot",
    authorId: seq % 2 ? "u1" : "b1",
    authorName: seq % 2 ? "Me" : "Deadline Watch",
    body: `Message ${seq}`,
    runId: null,
    approvalId: null,
    state: null,
    activity: null,
    attachments: null,
    createdAt: "2026-12-18T10:00:00Z",
  });

  function stubServer(history: unknown[]) {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        let out: unknown = {};
        if (url.startsWith("/api/bots/b1/dm")) out = info;
        else if (url.includes("/messages?after=0")) {
          await gate;
          out = { me: { id: "u1", admin: false }, messages: history, approvals: [], forms: [] };
        } else if (url.includes("/messages?after=")) out = { messages: [], approvals: [] };
        else if (url.includes("/calls")) out = { calls: [] };
        return new Response(JSON.stringify(out), { status: 200, headers: { "content-type": "application/json" } });
      }),
    );
    vi.stubGlobal(
      "EventSource",
      class {
        addEventListener() {}
        close() {}
        onerror = null;
      },
    );
    vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
    return () => release();
  }

  it("shows a quiet loading line, not the empty intro, until the first fetch answers", async () => {
    const release = stubServer([msg(1), msg(2), msg(3)]);
    const { el } = await render(<BotPage botId="b1" />);
    await flush();
    expect(el.textContent).not.toContain("Only you can see this conversation");
    expect(el.querySelector(".bp-loading")?.textContent).toContain("Loading the conversation");
    release();
    await flush();
    await flush();
    expect(el.textContent).toContain("Message 3");
    expect(el.textContent).not.toContain("Only you can see this conversation");
    expect(el.querySelector(".bp-loading")).toBeNull();
  });

  it("shows the intro only when the conversation really is empty", async () => {
    const release = stubServer([]);
    const { el } = await render(<BotPage botId="b1" />);
    await flush();
    expect(el.textContent).not.toContain("Only you can see this conversation");
    release();
    await flush();
    await flush();
    expect(el.textContent).toContain("Only you can see this conversation");
    expect(el.querySelector(".bp-loading")).toBeNull();
  });
});
