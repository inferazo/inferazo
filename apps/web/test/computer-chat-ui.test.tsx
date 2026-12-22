// @vitest-environment happy-dom
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NEW_BOT_INSTRUCTIONS, NewBotDialog } from "../app/(app)/ask/bots/bot/bot-list";
import { StopCheckins } from "../app/(app)/ask/bots/bot/bot-page";
import { BotPanel, ROUTINE_SUGGESTION } from "../app/(app)/ask/bots/bot/bot-panel";
import { ComputerChatCard } from "../app/(app)/ask/bots/bot/computer-card";
import { ComputerPanel } from "../app/(app)/ask/bots/bot/computer-panel";
import { ModeProvider } from "../lib/mode-context";
import { click, flush, render, type } from "./dom";

const redirects: string[] = [];
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    redirects.push(to);
    throw new Error(`NEXT_REDIRECT ${to}`);
  },
  usePathname: () => "/ask/bots/dm/b1",
  useRouter: () => ({ push: (to: string) => pushed.push(to) }),
}));
const pushed: string[] = [];
vi.mock("next/link", () => ({ default: (p: any) => <a href={p.href}>{p.children}</a> }));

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

let hidden = false;
Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (hidden ? "hidden" : "visible") });
async function setHidden(h: boolean) {
  hidden = h;
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
}

const running = {
  runsHere: true,
  state: "running",
  label: "Running",
  session: { id: "s1", status: "running", task: "Find the opening hours", active: true },
  computer: null,
  thumb: null,
  canControl: true,
};
const detail = (over: Record<string, unknown> = {}) => ({
  id: "s1",
  status: "running",
  active: true,
  task: "Find the opening hours",
  needs: null,
  site: "example.com",
  steps: [
    { n: 1, kind: "action", summary: "Open example.com", thought: null, url: null, thumb: "AAAA", isError: false },
  ],
  approval: null,
  answer: null,
  error: null,
  recording: null,
  downloads: [],
  canSave: false,
  filesUntil: null,
  ...over,
});

afterEach(() => {
  vi.unstubAllGlobals();
  hidden = false;
  document.body.innerHTML = "";
});

describe("Ask → Computers is gone", () => {
  it("/ask/computers and /computers open the bots' chat", async () => {
    const ask = (await import("../app/(app)/ask/computers/page")).default;
    const old = (await import("../app/(app)/computers/page")).default;
    expect(() => ask()).toThrow(/NEXT_REDIRECT/);
    expect(() => old()).toThrow(/NEXT_REDIRECT/);
    expect(redirects).toEqual(["/ask/bots", "/ask/bots"]);
  });
});

describe("the bot's computer inside the chat", () => {
  it("shows the live screen with the Watching | Take control pill and Stop, no task box, and fills the chat area with one exit icon", async () => {
    const calls = mockFetch({
      "GET /api/bots/b1/computer": () => running,
      "GET /api/computer-sessions/s1": () => detail(),
      "POST /api/computer-sessions/s1/view": () => ({ url: "about:blank", interactive: false, runner: "fake" }),
      "POST /api/computer-sessions/s1/take-over": () => ({ url: "about:blank", interactive: true, runner: "fake" }),
    });
    let closed = 0;
    const { el, unmount } = await render(<ComputerPanel botId="b1" botName="Ada" onClose={() => closed++} />);
    await flush();
    await flush();
    // Grok Bot's computer view takes the whole chat area.
    expect(el.querySelector('[data-testid="computer-panel"]')?.className).toContain("full");
    expect(el.textContent).toContain("Ada's computer");
    expect(el.textContent).toContain("Working");
    // The test runner is "fake" (no desktop): the newest screenshot stands in for the live stream.
    expect(el.querySelector("img")?.getAttribute("alt")).toBe("Ada's screen");
    const buttons = () => [...el.querySelectorAll("button")];
    expect(buttons().map((b) => b.textContent)).toEqual(expect.arrayContaining(["Stop"]));
    expect(buttons().some((b) => b.textContent === "Take over" || b.textContent === "Give back")).toBe(false);
    const pill = el.querySelector('[aria-label="Who has the computer"]')!;
    const [watching, control] = [...pill.querySelectorAll("button")];
    expect(watching!.textContent).toContain("Watching");
    expect(watching!.getAttribute("aria-pressed")).toBe("true");
    expect(control!.textContent).toContain("Take control");
    await click(control!);
    await flush();
    expect(calls.find((c) => c.method === "POST" && c.url.endsWith("/take-over"))?.url).toBe(
      "/api/computer-sessions/s1/take-over",
    );
    // Tasks come from the chat: no task box, no Start.
    expect(el.querySelector("input:not([type=checkbox]), textarea")).toBeNull();
    expect(el.textContent).not.toMatch(/Start /);
    expect(el.textContent).not.toMatch(/Start/);
    // One exit icon, top right, back to the conversation.
    await click(el.querySelector('[aria-label="Back to the conversation"]')!);
    expect(closed).toBe(1);
    unmount();
  });

  it("pauses while the tab is hidden: no stream, no polling, and says so", async () => {
    const calls = mockFetch({
      "GET /api/bots/b1/computer": () => running,
      "GET /api/computer-sessions/s1": () => detail(),
      "POST /api/computer-sessions/s1/view": () => ({ url: "about:blank", interactive: false, runner: "fake" }),
    });
    const { el, unmount } = await render(<ComputerPanel botId="b1" botName="Ada" onClose={() => {}} />);
    await flush();
    await flush();
    expect(el.querySelector("img")).not.toBeNull();
    await setHidden(true);
    expect(el.textContent).toContain("Screen paused while you're away");
    expect(el.querySelector("img")).toBeNull();
    const before = calls.length;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 1700));
    });
    expect(calls.length).toBe(before);
    await setHidden(false);
    await flush();
    await flush();
    expect(el.querySelector("img")).not.toBeNull();
    unmount();
  });
});

describe("computer cards in the chat", () => {
  it("the result card shows the recording and saves a downloaded file to the Library", async () => {
    const calls = mockFetch({
      "GET /api/computer-sessions/s1": () =>
        detail({
          status: "done",
          active: false,
          recording: "/api/computer-sessions/s1/recording",
          canSave: true,
          downloads: [{ name: "invoice-oct.pdf", size: 52000, state: "completed", savedId: null }],
        }),
      "POST /api/computer-sessions/s1/downloads": () => ({ saved: { id: "l1" } }),
    });
    let opened = 0;
    const { el, unmount } = await render(
      <ComputerChatCard
        a={{ type: "computer", sessionId: "s1", kind: "result" }}
        canAct
        onOpenComputer={() => opened++}
      />,
    );
    await flush();
    expect(el.textContent).toContain("invoice-oct.pdf");
    const btn = (t: string) => [...el.querySelectorAll("button")].find((b) => b.textContent?.includes(t))!;
    await click(btn("Watch the recording"));
    expect(el.querySelector("video")?.getAttribute("src")).toBe("/api/computer-sessions/s1/recording");
    await click(btn("Save to Library"));
    await flush();
    expect(calls.find((c) => c.method === "POST")).toMatchObject({
      url: "/api/computer-sessions/s1/downloads",
      body: { name: "invoice-oct.pdf" },
    });
    await click(btn("Bot's computer"));
    expect(opened).toBe(1);
    unmount();
  });

  it("an approval card under 'I need your OK' approves the step inline", async () => {
    const calls = mockFetch({
      "GET /api/computer-sessions/s1": () =>
        detail({ status: "waiting_approval", approval: { id: "a1", tool: "pc__click", summary: "Send the form" } }),
      "GET /api/gateway/approvals/a1": () => ({
        approval: {
          id: "a1",
          status: "pending",
          who: "Ada",
          step: 'Press "Send" on example.com',
          reason: "Sends data out",
          argsSummary: "",
        },
      }),
      "POST /api/gateway/approvals/a1": () => ({ status: "approved" }),
    });
    const { el, unmount } = await render(
      <ComputerChatCard
        a={{ type: "computer", sessionId: "s1", kind: "approval", approvalId: "a1" }}
        canAct
        onOpenComputer={() => {}}
      />,
    );
    await flush();
    await flush();
    // the Permissions card: the step names the website
    expect(el.textContent).toContain('Press "Send" on example.com');
    const approve = [...el.querySelectorAll("button")].find((b) => b.textContent === "Approve")!;
    expect([...el.querySelectorAll("button")].map((b) => b.textContent)).toContain("Say no");
    await click(approve);
    await flush();
    expect(calls.find((c) => c.method === "POST")).toMatchObject({
      url: "/api/gateway/approvals/a1",
      body: { decision: "approve" },
    });
    unmount();
  });
});

describe("the bot details panel", () => {
  it("says Bot's computer Awake/Asleep (Grok Bot's words) with a Show screen button", async () => {
    mockFetch({
      "GET /api/bots/routines": () => ({ routines: [] }),
      "GET /api/bots/b1/computer": () => ({
        ...running,
        state: "off",
        session: null,
        computer: { id: "c1", name: "Ada", status: "stopped", doing: null },
      }),
      "GET /api/bots/voices": () => ({ available: false, metered: false, voices: [], model: null, why: "Off" }),
    });
    let opened = 0;
    const { el, unmount } = await render(
      <BotPanel
        bot={{ id: "b1", name: "Ada", enabled: true, avatar: { color: "#000", glyph: "A" } }}
        canEdit
        voice={null}
        onVoice={() => {}}
        onOpenComputer={() => opened++}
        onClose={() => {}}
        library={null}
      />,
    );
    await flush();
    expect(el.textContent).toContain("Bot's computer");
    expect(el.textContent).toContain("Asleep");
    expect(el.textContent).not.toMatch(/Online|Offline/);
    await click([...el.querySelectorAll("button")].find((b) => b.textContent === "Show screen")!);
    expect(opened).toBe(1);
    unmount();
  });
});

describe("a bot with no computer yet", () => {
  it("says so and an admin gives it one with a button (it was shown as Asleep and could never wake)", async () => {
    const calls = mockFetch({
      "GET /api/bots/routines": () => ({ routines: [] }),
      "GET /api/bots/b1/computer": () => ({ ...running, state: "off", session: null, computer: null }),
      "POST /api/bots/b1/computer": () => ({
        ...running,
        state: "off",
        session: null,
        computer: { id: "c1", name: "Ada", status: "stopped", doing: null },
      }),
      "GET /api/bots/voices": () => ({ available: false, metered: false, voices: [], model: null, why: "Off" }),
    });
    const { el, unmount } = await render(
      <BotPanel
        bot={{ id: "b1", name: "Ada", enabled: true, avatar: { color: "#000", glyph: "A" } }}
        canEdit
        voice={null}
        onVoice={() => {}}
        onOpenComputer={() => {}}
        onClose={() => {}}
        library={null}
      />,
    );
    await flush();
    expect(el.textContent).toContain("No computer yet");
    expect(el.textContent).not.toContain("Asleep");
    await click([...el.querySelectorAll("button")].find((b) => b.textContent === "Give it a computer")!);
    await flush();
    expect(calls.some((c) => c.method === "POST" && c.url === "/api/bots/b1/computer")).toBe(true);
    expect(el.textContent).toContain("Asleep");
    unmount();
  });
});

describe("round 2: Grok Bot's live-test behaviour", () => {
  it("the panel says Connecting… until the screen is up", async () => {
    mockFetch({
      "GET /api/bots/b1/computer": () => ({ ...running, session: { ...running.session, status: "starting" } }),
      "GET /api/computer-sessions/s1": () => detail({ status: "starting", steps: [] }),
    });
    const { el, unmount } = await render(<ComputerPanel botId="b1" botName="Ada" onClose={() => {}} />);
    await flush();
    await flush();
    expect(el.textContent).toContain("Connecting…");
    unmount();
  });

  it("taking control switches the pill; Watching gives the computer back", async () => {
    const calls = mockFetch({
      "GET /api/bots/b1/computer": () => ({ ...running, session: { ...running.session, status: "paused" } }),
      "GET /api/computer-sessions/s1": () => detail({ status: "paused" }),
      "POST /api/computer-sessions/s1/view": () => ({ url: "about:blank", interactive: true, runner: "fake" }),
      "POST /api/computer-sessions/s1/give-back": () => ({ status: "running" }),
    });
    const { el, unmount } = await render(<ComputerPanel botId="b1" botName="Ada" onClose={() => {}} />);
    await flush();
    await flush();
    const pill = el.querySelector('[aria-label="Who has the computer"]')!;
    const [watching, control] = [...pill.querySelectorAll("button")];
    expect(control!.getAttribute("aria-pressed")).toBe("true");
    expect(el.textContent).toContain("switch back to Watching");
    await click(watching!);
    await flush();
    expect(calls.find((c) => c.url.endsWith("/give-back"))).toBeTruthy();
    unmount();
  });

  it("the answer shows link chips for the pages it visited and file cards from the Library", async () => {
    mockFetch({
      "GET /api/computer-sessions/s1": () =>
        detail({
          status: "done",
          active: false,
          pages: [
            {
              url: "https://en.wikipedia.org/wiki/Main_Page",
              site: "Wikipedia",
              title: "Wikipedia, the free encyclopedia",
            },
          ],
          downloads: [{ name: "report.pdf", size: 2_200_000, state: "completed", savedId: "lf1" }],
        }),
    });
    const { el, unmount } = await render(
      <ComputerChatCard a={{ type: "computer", sessionId: "s1", kind: "result" }} canAct onOpenComputer={() => {}} />,
    );
    await flush();
    const chip = el.querySelector<HTMLAnchorElement>(".bp-chip")!;
    expect(chip.getAttribute("href")).toBe("https://en.wikipedia.org/wiki/Main_Page");
    expect(chip.getAttribute("rel")).toContain("noopener");
    expect(chip.textContent).toContain("Wikipedia, the free encyclopedia");
    // no favicon is fetched from the site
    expect(el.querySelector(".bp-chips img")).toBeNull();
    const file = el.querySelector('[data-testid="computer-file"]')!;
    expect(file.textContent).toContain("report.pdf");
    expect(file.textContent).toContain("2.1 MB");
    expect(file.textContent).toContain("PDF");
    expect(file.querySelector("a")?.getAttribute("href")).toBe("/api/library/files/lf1");
    expect(file.textContent).not.toContain("Save to Library");
    unmount();
  });

  it("the login wall card opens an in-page secure form and the server fills the page", async () => {
    const calls = mockFetch({
      "GET /api/computer-sessions/s1/sign-in": () => ({ available: true, canSave: true, saveTo: "bot" }),
      "GET /api/computer-sessions/s1": () => detail({ status: "waiting_person", site: "github.com" }),
      "POST /api/computer-sessions/s1/sign-in": () => ({ state: "signed_in", saved: true }),
    });
    const { el, unmount } = await render(
      <ComputerChatCard
        a={{ type: "computer", sessionId: "s1", kind: "signin", site: "github.com" }}
        canAct
        onOpenComputer={() => {}}
      />,
    );
    await flush();
    const card = el.querySelector('[data-testid="computer-signin"]')!;
    expect(card.textContent).toContain("Sign in to github.com");
    expect(card.textContent).toContain("Vault · Opens a secure form");
    await click([...el.querySelectorAll("button")].find((b) => b.textContent === "Open")!);
    const dialog = el.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain("Email or username");
    expect(dialog.textContent).toContain("Securely save to Bot's Vault");
    const [user, pass] = [...dialog.querySelectorAll<HTMLInputElement>("input:not([type=checkbox])")];
    expect(pass!.type).toBe("password");
    await type(user!, "ada@example.com");
    await type(pass!, "s3cret");
    await act(async () => {
      dialog.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush();
    expect(calls.find((c) => c.method === "POST" && c.url.endsWith("/sign-in"))).toMatchObject({
      method: "POST",
      body: { site: "github.com", username: "ada@example.com", password: "s3cret", save: true },
    });
    expect(el.querySelector('[role="dialog"]')).toBeNull();
    unmount();
  });

  it("a member's sign-in is used once (no Vault box); a wrong password offers Try again", async () => {
    const calls = mockFetch({
      "GET /api/computer-sessions/s1/sign-in": () => ({ available: true, canSave: false, saveTo: null }),
      "GET /api/computer-sessions/s1": () => detail({ status: "waiting_person", site: "github.com" }),
      "POST /api/computer-sessions/s1/sign-in": () => ({ site: "github.com", state: "still_login", saved: false }),
    });
    const { el, unmount } = await render(
      <ComputerChatCard
        a={{ type: "computer", sessionId: "s1", kind: "signin", site: "github.com" }}
        canAct
        admin={false}
        onOpenComputer={() => {}}
      />,
    );
    await flush();
    await click([...el.querySelectorAll("button")].find((b) => b.textContent === "Open")!);
    const dialog = el.querySelector('[role="dialog"]')!;
    expect(dialog.querySelector("input[type=checkbox]")).toBeNull();
    expect(dialog.textContent).toContain("Used once for this task");
    await type(dialog.querySelector<HTMLInputElement>("input[type=password]")!, "wrong");
    await act(async () => {
      dialog.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush();
    expect(calls.find((c) => c.method === "POST" && c.url.endsWith("/sign-in"))?.body).toMatchObject({ save: false });
    expect(el.textContent).toContain("That didn't work");
    expect([...el.querySelectorAll("button")].some((b) => b.textContent === "Try again")).toBe(true);
    unmount();
  });

  it("a member may keep the login in their own Vault when the admin allows it", async () => {
    const calls = mockFetch({
      "GET /api/computer-sessions/s1/sign-in": () => ({ available: true, canSave: true, saveTo: "personal" }),
      "GET /api/computer-sessions/s1": () => detail({ status: "waiting_person", site: "github.com" }),
      "POST /api/computer-sessions/s1/sign-in": () => ({ site: "github.com", state: "signed_in", saved: true }),
    });
    const { el, unmount } = await render(
      <ComputerChatCard
        a={{ type: "computer", sessionId: "s1", kind: "signin", site: "github.com" }}
        canAct
        admin={false}
        onOpenComputer={() => {}}
      />,
    );
    await flush();
    await click([...el.querySelectorAll("button")].find((b) => b.textContent === "Open")!);
    await flush();
    const dialog = el.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain("Securely save for my tasks");
    await type(dialog.querySelector<HTMLInputElement>("input[type=password]")!, "s3cret");
    await act(async () => {
      dialog.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush();
    expect(calls.find((c) => c.method === "POST" && c.url.endsWith("/sign-in"))?.body).toMatchObject({ save: true });
    unmount();
  });

  it("when the server says sign-ins are not available here, the card says so and has no Open", async () => {
    mockFetch({
      "GET /api/computer-sessions/s1/sign-in": () => ({ available: false, canSave: false, saveTo: null }),
      "GET /api/computer-sessions/s1": () => detail({ status: "waiting_person", site: "github.com" }),
    });
    const { el, unmount } = await render(
      <ComputerChatCard
        a={{ type: "computer", sessionId: "s1", kind: "signin", site: "github.com" }}
        canAct
        onOpenComputer={() => {}}
      />,
    );
    await flush();
    await flush();
    expect(el.textContent).toContain("Sign-ins run on your own server");
    expect([...el.querySelectorAll("button")].some((b) => b.textContent === "Open")).toBe(false);
    unmount();
  });

  it("on Inferazo Cloud the sign-in card says sign-ins run on your own server, with no form", async () => {
    // the server decides (a Cloud plan with saved logins answers available: true)
    mockFetch({
      "GET /api/computer-sessions/s1/sign-in": () => ({ available: false, canSave: false, saveTo: null }),
      "GET /api/computer-sessions/s1": () => detail({ status: "waiting_person" }),
    });
    const { el, unmount } = await render(
      <ModeProvider mode="saas" model={null}>
        <ComputerChatCard
          a={{ type: "computer", sessionId: "s1", kind: "signin", site: "github.com" }}
          canAct
          onOpenComputer={() => {}}
        />
      </ModeProvider>,
    );
    await flush();
    expect(el.textContent).toContain("Sign-ins run on your own server");
    expect([...el.querySelectorAll("button")].some((b) => b.textContent === "Open")).toBe(false);
    unmount();
  });

  it("Activity suggests Create a routine when the bot has none", async () => {
    mockFetch({
      "GET /api/bots/routines": () => ({ routines: [] }),
      "GET /api/bots/b1/computer": () => ({ ...running, thumb: "AAAA" }),
      "GET /api/bots/voices": () => ({ available: false, metered: false, voices: [], model: null, why: "Off" }),
    });
    const said: string[] = [];
    const { el, unmount } = await render(
      <BotPanel
        bot={{ id: "b1", name: "Ada", enabled: true, avatar: { color: "#000", glyph: "A" } }}
        canEdit
        voice={null}
        onVoice={() => {}}
        onOpenComputer={() => {}}
        onSuggest={(t) => said.push(t)}
        onClose={() => {}}
        library={null}
      />,
    );
    await flush();
    expect(el.textContent).toContain("Suggested");
    expect(el.textContent).toContain("Awake");
    expect(el.querySelector(".bp-thumb img")).not.toBeNull();
    await click([...el.querySelectorAll("button")].find((b) => b.textContent?.includes("Create a routine"))!);
    expect(said).toEqual([ROUTINE_SUGGESTION]);
    unmount();
  });

  it("New Bot: a name and a drawn character, then Create opens its chat", async () => {
    pushed.length = 0;
    const calls = mockFetch({
      "POST /api/bots": () => ({ bot: { id: "nb1" } }),
      "PUT /api/bots/nb1/avatar": () => ({ bot: { id: "nb1" } }),
    });
    const { unmount } = await render(<NewBotDialog onClose={() => {}} />);
    // The dialog is portalled onto document.body.
    const el = document.body;
    expect(el.querySelector('[role="dialog"]')?.textContent).toContain("New Bot");
    // Never a "?" anywhere: characters by default, and the letter tile shows a plain bot until there is a name.
    expect(el.textContent).not.toContain("?");
    expect(el.querySelector(".bp-newbot-preview .bot-av")?.getAttribute("data-character")).toBe("blob");
    const letters = () => el.querySelector('[aria-label="Letters of the name"] .bot-av')!;
    expect(letters().querySelector("svg")).not.toBeNull();
    expect(el.querySelectorAll(".avp-grid button").length).toBeGreaterThanOrEqual(14);
    await type(el.querySelector<HTMLInputElement>("input")!, "Research Bot");
    expect(letters().textContent).toBe("RB");
    await click(el.querySelector('[aria-label="Owl"]')!);
    expect(el.querySelector('[aria-label="Owl"]')?.getAttribute("aria-pressed")).toBe("true");
    expect(el.querySelector(".bp-newbot-preview .bot-av")?.getAttribute("data-character")).toBe("owl");
    await act(async () => {
      el.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush();
    // The model list (Advanced) is read when the dialog opens; then Create saves the bot and its picture.
    const saves = calls.filter((c) => c.method !== "GET");
    expect(saves[0]).toMatchObject({
      method: "POST",
      url: "/api/bots",
      body: { name: "Research Bot", instructions: NEW_BOT_INSTRUCTIONS },
    });
    expect(saves[0]?.body.modelOption).toBeUndefined();
    expect(saves[1]).toMatchObject({
      method: "PUT",
      url: "/api/bots/nb1/avatar",
      // A new shape keeps the colour already chosen (the default Blob's purple here).
      body: { avatar: { character: "owl", color: "#895df3" } },
    });
    expect(pushed).toEqual(["/ask/bots/dm/nb1"]);
    unmount();
  });

  it("New Bot: the letter tile follows the name and takes a colour", async () => {
    pushed.length = 0;
    const calls = mockFetch({
      "POST /api/bots": () => ({ bot: { id: "nb2" } }),
      "PUT /api/bots/nb2/avatar": () => ({ bot: { id: "nb2" } }),
    });
    const { unmount } = await render(<NewBotDialog onClose={() => {}} />);
    const el = document.body;
    await click(el.querySelector('[aria-label="Letters of the name"]')!);
    // Create stays off until there is a name.
    expect(el.querySelector<HTMLButtonElement>(".gm-newbot button[type=submit]")?.disabled).toBe(true);
    await click(el.querySelector('[aria-label="Blue"]')!);
    await type(el.querySelector<HTMLInputElement>("input")!, "kimi");
    expect(el.querySelector(".bp-newbot-preview .bot-av")?.textContent).toBe("KI");
    await act(async () => {
      el.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush();
    // No letters stored: they follow the name if the bot is renamed.
    expect(calls.filter((c) => c.method !== "GET")[1]).toMatchObject({ body: { avatar: { color: "#3e82f4" } } });
    unmount();
  });
});

describe("round 3: account check before signing up, first-week check-ins", () => {
  const signupCard = async (info: Record<string, unknown>, post: Record<string, unknown> = {}) => {
    const calls = mockFetch({
      "POST /api/computer-sessions/s1/sign-up": () => post,
      "GET /api/computer-sessions/s1/sign-up": () => info,
      "GET /api/computer-sessions/s1": () => detail({ status: "waiting_person", site: "shop.example.com" }),
    });
    const r = await render(
      <ComputerChatCard
        a={{ type: "computer", sessionId: "s1", kind: "signup", site: "shop.example.com" }}
        canAct
        onOpenComputer={() => {}}
      />,
    );
    await flush();
    return { calls, ...r };
  };

  it("asks 'Create an account on <site>? Uses <email>' with Create and Not now; Create asks the server", async () => {
    const { el, calls, unmount } = await signupCard(
      {
        available: true,
        site: "shop.example.com",
        email: "ada@example.com",
        existing: null,
        waiting: true,
        canCreate: true,
        saveTo: "bot",
      },
      { site: "shop.example.com", decision: "created", state: "created", saved: "bot" },
    );
    const card = el.querySelector('[data-testid="computer-signup"]')!;
    expect(card.textContent).toContain("Create an account on shop.example.com?");
    expect(card.textContent).toContain("Uses ada@example.com");
    const labels = [...card.querySelectorAll("button")].map((b) => b.textContent);
    expect(labels).toEqual(["Create", "Not now"]);
    await click([...card.querySelectorAll("button")].find((b) => b.textContent === "Create")!);
    expect(calls.find((c) => c.method === "POST")).toMatchObject({ body: { decision: "create" } });
    expect(card.textContent).toContain("Account made. The password is in the Vault");
    // no password field anywhere: the server makes it
    expect(el.querySelector("input[type=password]")).toBeNull();
    unmount();
  });

  it("an account the bot already has: Sign in instead; nowhere to keep a password: no Create", async () => {
    const a = await signupCard({
      available: true,
      site: "shop.example.com",
      email: "ada@example.com",
      existing: "earlier",
      waiting: true,
      canCreate: true,
    });
    expect(a.el.textContent).toContain("Sign in to shop.example.com instead?");
    expect(a.el.textContent).toContain("The bot made an account there before");
    expect([...a.el.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Sign in instead", "Not now"]);
    a.unmount();
    const b = await signupCard({
      available: true,
      site: "shop.example.com",
      email: "sam@example.com",
      existing: null,
      waiting: true,
      canCreate: false,
    });
    expect([...b.el.querySelectorAll("button")].map((x) => x.textContent)).toEqual(["Not now"]);
    expect(b.el.textContent).toContain("an admin can create it");
    b.unmount();
  });

  it("where accounts cannot be kept (Inferazo Cloud), the card says so and offers nothing", async () => {
    const { el, unmount } = await signupCard({ available: false });
    expect(el.textContent).toContain("Accounts are made on your own server, not on app.inferazo.com");
    expect(el.querySelectorAll("button")).toHaveLength(0);
    unmount();
  });

  it("a check-in carries Stop check-ins, which turns them off (and back on)", async () => {
    const calls = mockFetch({ "POST /api/bots/routines/r1/checkins": (c) => ({ id: "r1", enabled: c.body.on }) });
    const { el, unmount } = await render(<StopCheckins routineId="r1" />);
    expect(el.textContent).toContain("First-week check-in");
    await click([...el.querySelectorAll("button")].find((b) => b.textContent === "Stop check-ins")!);
    expect(calls.at(-1)).toMatchObject({ method: "POST", body: { on: false } });
    expect(el.textContent).toContain("Check-ins stopped");
    await click([...el.querySelectorAll("button")].find((b) => b.textContent === "Turn them back on")!);
    expect(calls.at(-1)).toMatchObject({ body: { on: true } });
    unmount();
  });

  it("the panel lists the check-in routine, a member may switch it, and Create a routine is still suggested", async () => {
    const calls = mockFetch({
      "GET /api/bots/routines": () => ({
        routines: [
          {
            id: "r1",
            name: "First-week check-ins",
            botId: "b1",
            enabled: true,
            when: "Every hour",
            trigger: "schedule",
            config: { builtin: "checkins" },
          },
        ],
      }),
      "POST /api/bots/routines/r1/checkins": () => ({ id: "r1", enabled: false }),
      "GET /api/bots/b1/computer": () => ({ ...running, thumb: "AAAA" }),
      "GET /api/bots/voices": () => ({ available: false, metered: false, voices: [], model: null, why: "Off" }),
    });
    const { el, unmount } = await render(
      <BotPanel
        bot={{ id: "b1", name: "Ada", enabled: true, avatar: { color: "#000", glyph: "A" } }}
        canEdit={false}
        voice={null}
        onVoice={() => {}}
        onOpenComputer={() => {}}
        onSuggest={() => {}}
        onClose={() => {}}
        library={null}
      />,
    );
    await flush();
    expect(el.textContent).toContain("First-week check-ins");
    expect(el.textContent).toContain("Create a routine");
    const sw = el.querySelector<HTMLButtonElement>('[role="switch"]')!;
    expect(sw.disabled).toBe(false);
    await click(sw);
    expect(calls.find((c) => c.method === "POST")).toMatchObject({
      url: "/api/bots/routines/r1/checkins",
      body: { on: false },
    });
    unmount();
  });
});
