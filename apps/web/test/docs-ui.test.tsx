// @vitest-environment happy-dom

import { describe, expect, it, vi } from "vitest";
import { SuggestionCard } from "../app/(app)/ask/library/docs/[id]/doc-editor";
import { click, render } from "./dom";

vi.mock("@/lib/mode-context", () => ({ useMode: () => ({ mode: "saas" }), WhereItRuns: () => null }));
vi.mock("next/link", () => ({ default: (p: any) => <a href={p.href}>{p.children}</a> }));

const s = {
  id: "s1",
  instruction: "shorten it",
  createdByLabel: "Helper bot",
  stale: false,
  changes: [
    { id: 0, at: 1, before: ["Long paragraph."], after: ["Short."] },
    { id: 1, at: 3, before: [], after: ["| Item | Fee |"] },
  ],
};

describe("Docs: tracked changes", () => {
  it("shows what goes and what comes, and accepts only the ticked changes", async () => {
    const got: number[][] = [];
    const { el, unmount } = await render(<SuggestionCard s={s} onDecide={async (a) => void got.push(a)} />);
    expect(el.querySelector("del")?.textContent).toBe("Long paragraph.");
    expect([...el.querySelectorAll("ins")].map((i) => i.textContent)).toEqual(["Short.", "| Item | Fee |"]);
    expect(el.textContent).toContain("Helper bot: shorten it");
    const boxes = el.querySelectorAll<HTMLInputElement>("input[type=checkbox]");
    await click(boxes[0]!);
    const accept = [...el.querySelectorAll("button")].find((b) => b.textContent?.startsWith("Accept"))!;
    expect(accept.textContent).toBe("Accept 1 of 2");
    await click(accept);
    expect(got).toEqual([[1]]);
    await click([...el.querySelectorAll("button")].find((b) => b.textContent === "Reject all")!);
    expect(got[1]).toEqual([]);
    unmount();
  });

  it("a stale suggestion can only be rejected", async () => {
    const { el, unmount } = await render(<SuggestionCard s={{ ...s, stale: true }} onDecide={async () => {}} />);
    expect(el.textContent).toContain("The doc changed since this was suggested");
    const accept = [...el.querySelectorAll("button")].find((b) => b.textContent?.startsWith("Accept"))!;
    expect((accept as HTMLButtonElement).disabled).toBe(true);
    unmount();
  });
});
