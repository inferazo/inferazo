// @vitest-environment happy-dom
/**
 * Settings → Permissions → Network in the browser (Grok Bot's "Route Bot's traffic through this computer"): the
 * switch with the routed count, Devices (Online now / last seen, Remove through the in-page dialog), "Connect this
 * computer" showing the one-time command, and saving the allowed local addresses.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { NetworkSettings } from "../app/(app)/settings/approvals/network";
import { click, flush, render, type } from "./dom";

type Call = { method: string; url: string; body?: any };
afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

const view = {
  available: true,
  mode: "onprem",
  route: true,
  local: ["nas.local:5000"],
  routed: 128,
  devices: [
    {
      id: "d1",
      name: "Ana's Mac",
      status: "active",
      platform: "darwin-arm64",
      online: true,
      routed: 128,
      lastSeenAt: null,
    },
    { id: "d2", name: "Old laptop", status: "active", platform: null, online: false, routed: 0, lastSeenAt: null },
  ],
};

function serve() {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const c: Call = {
      method: init.method ?? "GET",
      url: String(input),
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
    };
    calls.push(c);
    if (c.url.endsWith("/devices") && c.method === "POST")
      return Response.json({ command: "inferazo-connect pair izp1.abc", expiresAt: new Date().toISOString() });
    if (c.method === "PATCH" && c.body?.local)
      return Response.json({ ...view, local: ["nas.local:5000", "printer.home"] });
    return Response.json(view);
  });
  return calls;
}
const button = (el: ParentNode, text: string) =>
  [...el.querySelectorAll("button")].find((b) => b.textContent?.trim() === text) as HTMLButtonElement;

describe("Settings → Permissions → Network", () => {
  it("shows the switch with the routed count and the devices", async () => {
    serve();
    const { el } = await render(<NetworkSettings />);
    await flush();
    expect(el.textContent).toContain("Route Bot's traffic through this computer");
    expect(el.textContent).toContain("128 connections routed this session");
    expect((el.querySelector('input[role="switch"]') as HTMLInputElement).checked).toBe(true);
    expect(el.textContent).toContain("Online now");
    expect(el.textContent).toContain("Last seen never");
  });

  it("switches routing off, connects a computer, saves local addresses and removes a device", async () => {
    const calls = serve();
    const { el } = await render(<NetworkSettings />);
    await flush();
    await click(el.querySelector('input[role="switch"]') as HTMLInputElement);
    await flush();
    expect(calls.some((c) => c.method === "PATCH" && c.body?.route === false)).toBe(true);

    await click(button(el, "Connect this computer"));
    await flush();
    expect(el.querySelector('[data-testid="pairing"] pre')?.textContent).toBe("inferazo-connect pair izp1.abc");

    await type(el.querySelector("textarea") as HTMLTextAreaElement, "nas.local:5000\nprinter.home");
    await click(button(el, "Save addresses"));
    await flush();
    expect(calls.find((c) => c.method === "PATCH" && c.body?.local)?.body.local).toBe("nas.local:5000\nprinter.home");

    await click(button(el, "Remove"));
    await flush();
    const dialog = document.querySelector('[role="alertdialog"]') as HTMLElement;
    expect(dialog.textContent).toContain("Remove Ana's Mac?");
    await click(button(dialog, "Remove"));
    await flush();
    expect(calls.some((c) => c.method === "DELETE" && c.url.endsWith("/api/settings/network/devices/d1"))).toBe(true);
  });
});

describe("Settings → Permissions → Network inside the desktop app", () => {
  it("shows This desktop app only in the app, and connects it with one click", async () => {
    const calls = serve();
    const { el, unmount } = await render(<NetworkSettings />);
    await flush();
    expect(el.querySelector('[data-testid="desktop-card"]')).toBeNull();
    unmount();

    const paired: string[] = [];
    let info = {
      version: "0.1.0",
      platform: "macos-aarch64",
      server: "http://localhost",
      paired: false,
      removed: false,
      connect: { state: "off", routed: 0, message: "" },
      connect_bundled: true,
      this_computer: false,
    };
    const opened: number[] = [];
    vi.stubGlobal("__INFERAZO_DESKTOP__", {
      info: async () => info,
      status: async () => info,
      pair: async (code: string) => {
        paired.push(code);
        info = { ...info, paired: true, connect: { state: "online", routed: 3, message: "" } };
        return info;
      },
      openSettings: async () => {
        opened.push(1);
      },
    });
    const r = await render(<NetworkSettings />);
    await flush();
    const card = r.el.querySelector('[data-testid="desktop-card"]') as HTMLElement;
    expect(card.textContent).toContain("Not connected yet.");
    expect(card.textContent).toContain("Off. Switch it on in the app's Desktop Settings");
    // The pairing code the server makes goes to the app, never shown as a command.
    calls.length = 0;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init: RequestInit = {}) => {
      calls.push({ method: init.method ?? "GET", url: String(input) });
      if (String(input).endsWith("/devices")) return Response.json({ code: "izp1.xyz", command: "x", expiresAt: "" });
      return Response.json(view);
    });
    await click(button(card, "Connect this desktop app"));
    await flush();
    expect(paired).toEqual(["izp1.xyz"]);
    expect(card.textContent).toContain("Online now · 3 connections routed");
    await click(button(card, "Desktop Settings…"));
    expect(opened.length).toBe(1);
  });
});
