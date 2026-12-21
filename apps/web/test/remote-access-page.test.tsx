// @vitest-environment happy-dom
/** Settings → Remote access in the browser: the three modes with what each exposes, the warnings, devices, revoke all. */
import { afterEach, describe, expect, it, vi } from "vitest";
import RemoteAccess from "../app/(app)/settings/remote/page";
import { MODES, PROVIDERS } from "../lib/remote-access";
import { click, flush, render } from "./dom";

vi.mock("next/link", () => ({ default: (p: any) => <a href={p.href}>{p.children}</a> }));

function view(over: Record<string, unknown> = {}, settings: Record<string, unknown> = {}) {
  return {
    settings: {
      mode: "off",
      provider: "frp",
      relayHost: "",
      relayPort: 7000,
      tls: "acme",
      requireStrongAuth: true,
      requireDevice: true,
      sessionHours: 12,
      ...settings,
    },
    appUrl: "https://ai.firm.example",
    addressProblem: null,
    entryReady: true,
    modes: MODES,
    providers: PROVIDERS,
    relay: null,
    devices: [],
    sessions: [],
    readiness: { people: 4, withPasskey: 1, sso: false },
    ...over,
  };
}

function serve(v: ReturnType<typeof view>) {
  const calls: { method: string; url: string; body?: any }[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    const method = init.method ?? "GET";
    calls.push({ method, url, body: init.body ? JSON.parse(String(init.body)) : undefined });
    if (method === "PUT") return Response.json({ ...v, settings: { ...v.settings, ...calls.at(-1)!.body } });
    if (method === "DELETE" && url.endsWith("/sessions")) return Response.json({ ended: 2 });
    if (method === "POST" && url.endsWith("/devices"))
      return Response.json(
        {
          id: "d9",
          name: "Amina's iPhone",
          link: "https://ai.firm.example/remote/join?code=d9.abc",
          qrSvg: "<svg/>",
          expiresAt: "2026-12-19T10:00:00Z",
        },
        { status: 201 },
      );
    return Response.json(v);
  });
  return calls;
}

const button = (el: HTMLElement, text: string) =>
  [...el.querySelectorAll("button")].find((b) => b.textContent?.trim() === text) as HTMLButtonElement | undefined;

afterEach(() => vi.unstubAllGlobals());

describe("Settings → Remote access", () => {
  it("shows the three modes with what each exposes; Off is current and choosing another saves it", async () => {
    const calls = serve(view());
    const { el, unmount } = await render(<RemoteAccess />);
    await flush();
    const cards = [...el.querySelectorAll("[data-mode]")];
    expect(cards.map((c) => c.querySelector("h3")?.textContent)).toEqual([
      "Off (current)",
      "Same network only",
      "Away from home",
    ]);
    expect(cards[0]!.textContent).toContain("From outside the office: nothing");
    expect(cards[2]!.textContent).toContain("No port is opened in the office firewall");
    expect(el.textContent).toContain("Devices can be added once remote access is on.");
    await click(button(el, "Use Away from home")!);
    await flush();
    expect(calls.find((c) => c.method === "PUT")?.body).toEqual({ mode: "away" });
    expect(el.querySelector("[data-mode=away] h3")?.textContent).toBe("Away from home (current)");
    unmount();
  });

  it("warns when the entry is not installed, the address cannot work outside, and people lack passkeys", async () => {
    serve(
      view({
        entryReady: false,
        addressProblem: "The app's address (ai.office.local) is a name that only works inside the office.",
      }),
    );
    const { el, unmount } = await render(<RemoteAccess />);
    await flush();
    const errs = [...el.querySelectorAll(".err")].map((e) => e.textContent);
    expect(errs.join(" ")).toContain("only works inside the office");
    expect(errs.join(" ")).toContain("REMOTE_INGRESS_SECRET");
    expect(el.textContent).toContain("3 of 4 people have no passkey yet");
    unmount();
  });

  it("Cloudflare Tunnel is shown as a warning: Cloudflare can read the traffic", async () => {
    serve(view({}, { provider: "cloudflare", mode: "away" }));
    const { el, unmount } = await render(<RemoteAccess />);
    await flush();
    const warn = [...el.querySelectorAll(".err")].map((e) => e.textContent).join(" ");
    expect(warn).toContain("Cloudflare can read everything");
    expect(el.textContent).toContain("docker compose --profile remote-cloudflare up -d");
    expect(el.querySelector("#rh")).toBeNull();
    unmount();
  });

  it("adding a device shows its link and QR code once; revoke all asks first, in the page", async () => {
    const calls = serve(
      view(
        {
          devices: [
            {
              id: "d1",
              name: "Ben's laptop",
              status: "active",
              person: "ben@firm.example",
              createdAt: "2026-12-17T08:00:00Z",
              joinedAt: "2026-12-17T08:05:00Z",
              lastSeenAt: "2026-12-17T09:00:00Z",
              lastIp: "203.0.113.7",
            },
          ],
          sessions: [
            {
              email: "ben@firm.example",
              device: "Ben's laptop",
              address: "203.0.113.7",
              signedInAt: "2026-12-17T09:00:00Z",
              endsAt: "2026-12-17T21:00:00Z",
            },
          ],
        },
        { mode: "away", relayHost: "relay.firm.example" },
      ),
    );
    const { el, unmount } = await render(<RemoteAccess />);
    await flush();
    expect(el.textContent).toContain("Ben's laptop");
    expect(el.textContent).toContain("from 203.0.113.7");
    const name = el.querySelector("#dn") as HTMLInputElement;
    const { type } = await import("./dom");
    await type(name, "Amina's iPhone");
    await click(button(el, "Add a device")!);
    await flush();
    const invite = el.querySelector("[data-invite]")!;
    expect(invite.textContent).toContain("https://ai.firm.example/remote/join?code=d9.abc");
    expect(invite.querySelector("img")?.getAttribute("src")).toMatch(/^data:image\/svg\+xml/);

    await click(button(el, "Revoke all remote sessions")!);
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    expect(el.textContent).toContain("Office sessions stay.");
    await click(button(el, "Yes, revoke them")!);
    await flush();
    expect(calls.some((c) => c.method === "DELETE" && c.url === "/api/settings/remote/sessions")).toBe(true);
    expect(el.textContent).toContain("Signed out 2 remote sessions");
    unmount();
  });
});
