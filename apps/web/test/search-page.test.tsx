// @vitest-environment happy-dom

import { describe, expect, it, vi } from "vitest";
import Search from "../app/(app)/search/page";
import { flush, render, type } from "./dom";

vi.mock("@/lib/client", async (orig) => ({
  ...(await orig<typeof import("../lib/client")>()),
  api: async () => ({
    bots: [],
    messages: [],
    items: [
      { type: "task", id: "t1", title: "QA test card", detail: "To do", href: "/tasks?card=t1" },
      { type: "contact", id: "c1", title: "Quinn Tester", detail: "quinn@qa-test.example", href: "/contacts?id=c1" },
    ],
  }),
}));
vi.mock("next/link", () => ({ default: (p: any) => <a href={p.href}>{p.children}</a> }));

describe("Search page", () => {
  it("lists task cards and contacts under their own headings, linking to them", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { el, unmount } = await render(<Search />);
    await type(el.querySelector("#search-q") as HTMLInputElement, "QA test");
    await vi.advanceTimersByTimeAsync(300);
    await flush();
    expect([...el.querySelectorAll("h2")].map((h) => h.textContent)).toEqual(["Task cards", "Contacts"]);
    expect(el.querySelector('a[href="/tasks?card=t1"]')?.textContent).toContain("QA test card");
    expect(el.querySelector('a[href="/contacts?id=c1"]')?.textContent).toContain("Quinn Tester");
    expect(el.textContent).not.toContain("Nothing found");
    unmount();
    vi.useRealTimers();
  });
});
