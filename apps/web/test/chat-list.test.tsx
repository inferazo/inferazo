// @vitest-environment happy-dom

import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatList, type ChatListRow, chatWhen } from "../app/(app)/ask/chat-list";
import { click, flush, key, render, type } from "./dom";

const chats: ChatListRow[] = [
  {
    id: "c1",
    title: "What is our policy on patient parking fees?",
    mode: "documents",
    updatedAt: new Date().toISOString(),
  },
  { id: "c2", title: "Holiday rota", mode: "general", updatedAt: "2026-12-01T09:00:00Z" },
];

function setup(over: Partial<Parameters<typeof ChatList>[0]> = {}) {
  const p = {
    kind: "chat" as const,
    chats,
    activeId: "c1",
    onOpen: vi.fn(),
    onNew: vi.fn(),
    onRename: vi.fn(async () => {}),
    onDelete: vi.fn(),
    drawerOpen: false,
    onDrawer: vi.fn(),
    ...over,
  };
  return render(<ChatList {...p} />).then((r) => ({ p, ...r }));
}

let cleanup: (() => void) | undefined;
afterEach(() => cleanup?.());

describe("Ask chat list", () => {
  it("one line per title with the full title on hover, a muted date / mode line, the active chat marked", async () => {
    const { el, unmount } = await setup();
    cleanup = unmount;
    const rows = el.querySelectorAll("li.ci-row");
    expect(rows).toHaveLength(2);
    const first = rows[0]!.querySelector("button.ci")!;
    expect(first.getAttribute("title")).toBe(chats[0]!.title);
    expect(first.querySelector(".ci-title")!.textContent).toBe(chats[0]!.title);
    expect(first.querySelector(".ci-sub")!.textContent).toMatch(/^Today /);
    expect(first.getAttribute("aria-current")).toBe("true");
    expect(rows[0]!.className).toContain("on");
    expect(rows[1]!.querySelector(".ci-sub")!.textContent).toBe("1 Dec · General");
    // Actions are a button on every row, not hover-only text.
    expect(rows[1]!.querySelector("button.ci-more")!.getAttribute("aria-haspopup")).toBe("menu");
    expect(el.querySelector(".chatlist-top .btn")!.textContent).toContain("New chat");
  });

  it("keyboard: ArrowDown opens the ⋯ menu on Rename, arrows move, Escape closes back to the button", async () => {
    const { el, unmount } = await setup();
    cleanup = unmount;
    const more = el.querySelectorAll<HTMLButtonElement>("button.ci-more")[1]!;
    more.focus();
    await key(more, "ArrowDown");
    await flush();
    const menu = el.querySelector('[role="menu"]')!;
    expect(more.getAttribute("aria-expanded")).toBe("true");
    const items = menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]');
    expect([...items].map((i) => i.textContent)).toEqual(["Rename", "Delete"]);
    expect(document.activeElement).toBe(items[0]);
    await key(items[0]!, "ArrowDown");
    expect(document.activeElement).toBe(items[1]);
    await key(items[1]!, "ArrowDown");
    expect(document.activeElement).toBe(items[0]);
    await key(items[0]!, "Escape");
    expect(el.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(more);
  });

  it("rename edits across the row: Enter (submit) saves, Escape cancels", async () => {
    const { el, p, unmount } = await setup();
    cleanup = unmount;
    const more = el.querySelectorAll<HTMLButtonElement>("button.ci-more")[0]!;
    await click(more);
    await flush();
    await click(el.querySelector('[role="menuitem"]')!);
    let input = el.querySelector<HTMLInputElement>("#rename-c1")!;
    expect(input.value).toBe(chats[0]!.title);
    // The row is the edit form; nothing else squeezes in beside the field but two small icon buttons.
    const form = el.querySelector("li.ci-row.editing form.ci-edit")!;
    expect([...form.querySelectorAll("button")].map((b) => b.getAttribute("aria-label"))).toEqual([
      "Save name",
      "Cancel",
    ]);
    await type(input, "Parking fees");
    await key(input, "Escape");
    expect(el.querySelector("#rename-c1")).toBeNull();
    expect(p.onRename).not.toHaveBeenCalled();

    await click(el.querySelectorAll<HTMLButtonElement>("button.ci-more")[0]!);
    await flush();
    await click(el.querySelector('[role="menuitem"]')!);
    input = el.querySelector<HTMLInputElement>("#rename-c1")!;
    await type(input, "Parking fees");
    // Enter in the field submits its form.
    await act(async () => input.form!.requestSubmit());
    await flush();
    expect(p.onRename).toHaveBeenCalledWith("c1", "Parking fees");
    expect(el.querySelector("#rename-c1")).toBeNull();
  });

  it("Delete from the menu asks the page to delete that chat", async () => {
    const { el, p, unmount } = await setup();
    cleanup = unmount;
    await click(el.querySelectorAll("button.ci-more")[1]!);
    await flush();
    await click(el.querySelectorAll('[role="menuitem"]')[1]!);
    expect(p.onDelete).toHaveBeenCalledWith(chats[1]);
  });

  it("on phones the list is a sheet: open adds a backdrop, Escape closes it", async () => {
    const { el, p, unmount } = await setup({ drawerOpen: true });
    cleanup = unmount;
    expect(el.querySelector("nav.chatlist")!.className).toContain("open");
    expect(el.querySelector(".chatlist-backdrop")).not.toBeNull();
    await key(document.body, "Escape");
    expect(p.onDrawer).toHaveBeenCalledWith(false);
  });

  it("dates read like a chat app", () => {
    const now = new Date("2026-12-17T10:00:00");
    expect(chatWhen("2026-12-16T09:00:00", now)).toBe("Yesterday");
    expect(chatWhen("2026-12-01T09:00:00", now)).toBe("1 Dec");
    expect(chatWhen("2025-12-01T09:00:00", now)).toBe("1 Dec 2025");
    expect(chatWhen(null, now)).toBe("");
  });
});
