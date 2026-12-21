// @vitest-environment happy-dom

import { describe, expect, it, vi } from "vitest";
import ConnectWizard from "../app/(app)/connectors/new/page";
import { flush, render } from "./dom";

let allowed = false;
vi.mock("@/lib/client", async (orig) => ({
  ...(await orig<typeof import("../lib/client")>()),
  api: async (path: string) => {
    if (path === "/api/connectors/apps") return { apps: [], redirectUris: {} };
    return {
      mode: allowed ? "onprem" : "saas",
      kinds: [],
      catalog: [
        {
          id: "twenty-crm",
          name: "Twenty CRM",
          repo: "mhenry3164/twenty-crm-mcp-server",
          licence: "MIT",
          stars: 10,
          lastPush: "2026-11-01",
          tested: "yes",
          keysFrom: "Twenty → Settings → API keys",
          env: [{ name: "TWENTY_API_KEY", label: "API key", secret: true, required: true }],
          allowed,
          reason: allowed ? null : "Runs on your own server: other apps run as separate programs.",
        },
      ],
    };
  },
}));
vi.mock("next/link", () => ({ default: (p: any) => <a href={p.href}>{p.children}</a> }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => {} }) }));

describe("Connect an app (catalog apps)", () => {
  it("in the trial an app that can't run there shows where it runs, with no key form", async () => {
    allowed = false;
    window.history.pushState({}, "", "/connectors/new?provider=apps&app=twenty-crm");
    const { el, unmount } = await render(<ConnectWizard />);
    await flush();
    expect(el.textContent).toContain("Runs on your own server.");
    expect(el.textContent).not.toContain("Save and start it");
    expect(el.querySelector("#TWENTY_API_KEY")).toBeNull();
    unmount();
  });

  it("on the office's server the form is there", async () => {
    allowed = true;
    window.history.pushState({}, "", "/connectors/new?provider=apps&app=twenty-crm");
    const { el, unmount } = await render(<ConnectWizard />);
    await flush();
    expect(el.textContent).toContain("Save and start it");
    expect(el.querySelector("#TWENTY_API_KEY")).not.toBeNull();
    unmount();
  });
});
