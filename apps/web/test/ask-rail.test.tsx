// @vitest-environment happy-dom

import { beforeEach, describe, expect, it, vi } from "vitest";
import { click, flush, render } from "./dom";

const api = vi.fn();
const push = vi.fn();
let path = "/ask/bots/dm/b2";
vi.mock("@/lib/client", async (orig) => ({
  ...(await orig<typeof import("../lib/client")>()),
  api: (...a: any[]) => api(...a),
}));
vi.mock("next/navigation", () => ({ usePathname: () => path, useRouter: () => ({ push }) }));
vi.mock("next/link", () => ({
  default: (p: any) => (
    <a href={p.href} className={p.className} aria-label={p["aria-label"]} aria-current={p["aria-current"]}>
      {p.children}
    </a>
  ),
}));
vi.mock("@/lib/auth-client", () => ({ authClient: { signOut: vi.fn() } }));

const today = new Date().toISOString();
const old = new Date(Date.now() - 9 * 86_400_000).toISOString();

beforeEach(() => {
  api.mockReset();
  push.mockReset();
  localStorage.clear();
  api.mockImplementation(async (url: string, init?: any) => {
    if (url === "/api/bots")
      return {
        bots: [
          { id: "b1", name: "Test Bot", enabled: true },
          { id: "b2", name: "GTM", enabled: true },
        ],
      };
    if (url === "/api/bots/dms") return { dms: [] };
    if (url === "/api/bots/approvals") return { approvals: [{}, {}] };
    if (url === "/api/chats")
      return {
        chats: [
          { id: "c1", title: "Leave policy", mode: "documents", updatedAt: today },
          { id: "c2", title: "Old question", mode: "general", updatedAt: old },
          { id: "c3", title: "A code chat", mode: "code", updatedAt: today },
        ],
      };
    if (url === "/api/chats/c1" && init?.method === "DELETE") return {};
    if (url.startsWith("/api/spaces")) return { spaces: [] };
    throw new Error(`unexpected ${url}`);
  });
});

async function mount() {
  const { AskRail } = await import("../app/(app)/ask-rail");
  const props = { admin: true, tenantName: "Harbor Legal", email: "dana@harbor.example", role: "owner", mode: "saas" };
  const r = await render(<AskRail {...props} />);
  await flush();
  return r;
}

describe("Ask rail (Grok Bot shell)", () => {
  it("compact: Chat and one avatar tile per bot, the open bot marked; no tab bar, no names", async () => {
    path = "/ask/bots/dm/b2";
    localStorage.setItem("iz.ask.rail", "compact");
    const { el, unmount } = await mount();
    const tiles = [...el.querySelectorAll(".ar-tile")];
    expect(tiles.map((t) => t.getAttribute("aria-label"))).toEqual(["Chat", "Test Bot", "GTM"]);
    expect(el.querySelector('.ar-tile[aria-current="page"]')?.getAttribute("aria-label")).toBe("GTM");
    expect(el.querySelector(".ar-name")).toBeNull();
    expect(document.querySelector(".asktabs")).toBeNull();
    unmount();
  });

  it("expanded: names, and the chats (not code chats) grouped Today / Earlier", async () => {
    path = "/ask";
    localStorage.setItem("iz.ask.rail", "wide");
    const { el, unmount } = await mount();
    expect([...el.querySelectorAll(".ar-name")].map((n) => n.textContent)).toEqual(["Chat", "Test Bot", "GTM"]);
    expect([...el.querySelectorAll(".ar-group .ar-sub")].map((n) => n.textContent)).toEqual(["Today", "Earlier"]);
    expect(el.textContent).toContain("Leave policy");
    expect(el.textContent).not.toContain("A code chat");
    await click(el.querySelector<HTMLButtonElement>(".ci")!);
    expect(push).toHaveBeenCalledWith("/ask?chat=c1");
    unmount();
  });

  it("deleting a chat from its menu asks in the page first", async () => {
    path = "/ask";
    localStorage.setItem("iz.ask.rail", "wide");
    const { el, unmount } = await mount();
    await click(el.querySelector("button.ci-more")!);
    await flush();
    await click([...el.querySelectorAll('[role="menuitem"]')].find((m) => m.textContent === "Delete")!);
    await flush();
    const dlg = document.querySelector('[role="alertdialog"]')!;
    expect(dlg.textContent).toContain('"Leave policy"');
    await click([...dlg.querySelectorAll("button")].find((b) => b.textContent === "Delete")!);
    await flush();
    expect(api.mock.calls.some(([u, i]) => u === "/api/chats/c1" && i?.method === "DELETE")).toBe(true);
    unmount();
  });

  it("the launcher keeps every area one click away, with the approvals count", async () => {
    path = "/ask";
    localStorage.setItem("iz.ask.rail", "compact");
    const { el, unmount } = await mount();
    await click(el.querySelector('[aria-label="Apps and tools"]')!);
    const pop = el.querySelector(".ar-launcher")!;
    const hrefs = [...pop.querySelectorAll("a")].map((a) => a.getAttribute("href"));
    for (const h of [
      "/ask/scribe",
      "/ask/voice",
      "/ask/images",
      "/ask/create",
      "/ask/library",
      "/ask/data",
      "/ask/code",
      "/computers",
      "/ask/bots/routines",
      "/ask/bots/approvals",
      "/status",
      "/settings",
    ])
      expect(hrefs).toContain(h);
    expect(el.querySelector(".ar-badge")?.textContent).toBe("2");
    unmount();
  });
});
