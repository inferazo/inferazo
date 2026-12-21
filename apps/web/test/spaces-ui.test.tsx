// @vitest-environment happy-dom

import { beforeEach, describe, expect, it, vi } from "vitest";
import { SpaceSwitcher } from "../app/(app)/space-switcher";
import SpacesPage from "../app/(app)/spaces/page";
import { click, flush, render, type } from "./dom";

const calls: { path: string; opts?: any }[] = [];
let spaces = [{ id: "g", name: "General", kind: "general", color: null }];
vi.mock("@/lib/client", async (orig) => ({
  ...(await orig<typeof import("../lib/client")>()),
  api: async (path: string, opts?: any) => {
    calls.push({ path, opts });
    if (path === "/api/spaces" && opts?.method === "POST") {
      spaces = [...spaces, { id: "n", name: opts.json.name, kind: opts.json.kind, color: null }];
      return {};
    }
    if (path === "/api/spaces")
      return {
        current: "g",
        mine: spaces,
        all: spaces.map((s) => ({ ...s, archivedAt: null, members: 1, myRole: "manager", description: null })),
        canCreateTeam: true,
      };
    if (path === "/api/spaces/shares") return { out: [], in: [], items: [] };
    return {};
  },
}));
vi.mock("next/link", () => ({ default: (p: any) => <a href={p.href}>{p.children}</a> }));

describe("Spaces", () => {
  beforeEach(() => {
    calls.length = 0;
    spaces = [{ id: "g", name: "General", kind: "general", color: null }];
  });

  it("the sidebar switcher shows a new space as soon as the Spaces page makes it", async () => {
    const side = await render(<SpaceSwitcher />);
    const page = await render(<SpacesPage />);
    await flush();
    expect(side.el.querySelectorAll("option")).toHaveLength(1);
    await type(page.el.querySelector("#sp-name") as HTMLInputElement, "QA team");
    await click(page.el.querySelector("button[type=submit]")!);
    await flush();
    expect([...side.el.querySelectorAll("option")].map((o) => o.textContent)).toEqual(["General", "QA team"]);
    side.unmount();
    page.unmount();
  });

  it("typing a new space's name sends no requests", async () => {
    const page = await render(<SpacesPage />);
    await flush();
    const before = calls.length;
    const input = page.el.querySelector("#sp-name") as HTMLInputElement;
    for (const v of ["Q", "QA", "QA ", "QA t", "QA te"]) await type(input, v);
    await flush();
    expect(calls.slice(before)).toEqual([]);
    page.unmount();
  });

  it("with the server's list the switcher is drawn at once and fetches nothing", async () => {
    const side = await render(
      <SpaceSwitcher
        initial={{
          current: "g",
          mine: [
            { id: "g", name: "General", kind: "general", color: null },
            { id: "f", name: "Finance", kind: "team", color: null },
          ],
        }}
      />,
    );
    expect(side.el.querySelectorAll("option")).toHaveLength(2);
    await flush();
    expect(calls).toEqual([]);
    side.unmount();
  });
});
