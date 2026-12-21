// @vitest-environment happy-dom

import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { askConfirm, askText, showToast } from "../lib/in-page-dialog";
import { click, flush, key, render, type } from "./dom";

const api = vi.fn();
vi.mock("@/lib/client", async (orig) => ({
  ...(await orig<typeof import("../lib/client")>()),
  api: (...a: any[]) => api(...a),
}));
vi.mock("@/lib/mode-context", () => ({
  useMode: () => ({ mode: "saas" }),
  WhereItRuns: () => null,
  TrialDataWarning: () => null,
}));
vi.mock("next/link", () => ({ default: (p: any) => <a href={p.href}>{p.children}</a> }));

const dialog = () => document.querySelector<HTMLElement>('[role="alertdialog"]');
const button = (label: string) =>
  [...(dialog()?.querySelectorAll("button") ?? [])].find((b) => b.textContent === label) as HTMLButtonElement;

beforeEach(() => {
  api.mockReset();
  // The browser's own dialogs must never be reached.
  for (const k of ["alert", "confirm", "prompt"] as const)
    (window as any)[k] = vi.fn(() => {
      throw new Error(`window.${k} called`);
    });
});
afterEach(async () => {
  // Close anything left open so tests don't leak into each other.
  if (dialog()) await key(dialog()!, "Escape");
});

describe("askConfirm", () => {
  it("shows an accessible in-page dialog; the confirm button resolves true", async () => {
    let p!: Promise<boolean>;
    await act(async () => {
      p = askConfirm({ message: "Delete this note?", confirmLabel: "Delete", danger: true });
    });
    const d = dialog()!;
    expect(d.getAttribute("aria-modal")).toBe("true");
    expect(d.querySelector("h2")!.textContent).toBe("Delete this note?");
    expect(button("Delete").className).toContain("ipd-danger");
    expect(document.activeElement).toBe(button("Delete"));
    await click(button("Delete"));
    await expect(p).resolves.toBe(true);
    expect(dialog()).toBeNull();
  });

  it("Cancel, Escape and a click on the backdrop all resolve false", async () => {
    for (const how of ["cancel", "escape", "backdrop"]) {
      let p!: Promise<boolean>;
      await act(async () => {
        p = askConfirm("Remove it?");
      });
      if (how === "cancel") await click(button("Cancel"));
      else if (how === "escape") await key(dialog()!, "Escape");
      else
        await act(async () => {
          document.querySelector(".ipd-back")!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
        });
      await expect(p, how).resolves.toBe(false);
      expect(dialog()).toBeNull();
    }
  });

  it("Tab stays inside the dialog and focus goes back to where it was", async () => {
    const before = document.createElement("button");
    document.body.appendChild(before);
    before.focus();
    let p!: Promise<boolean>;
    await act(async () => {
      p = askConfirm({ message: "Go on?", confirmLabel: "Yes" });
    });
    expect(document.activeElement).toBe(button("Yes"));
    await key(button("Yes"), "Tab");
    expect(document.activeElement).toBe(button("Cancel"));
    await key(button("Cancel"), "Tab", { shiftKey: true });
    expect(document.activeElement).toBe(button("Yes"));
    await click(button("Cancel"));
    await p;
    expect(document.activeElement).toBe(before);
    before.remove();
  });

  it("a second question cancels the first", async () => {
    let a!: Promise<boolean>;
    let b!: Promise<boolean>;
    await act(async () => {
      a = askConfirm("First?");
      b = askConfirm({ message: "Second?", confirmLabel: "OK" });
    });
    await expect(a).resolves.toBe(false);
    expect(dialog()!.querySelector("h2")!.textContent).toBe("Second?");
    await click(button("OK"));
    await expect(b).resolves.toBe(true);
  });
});

describe("askText and showToast", () => {
  it("askText returns the typed text, or null when cancelled", async () => {
    let p!: Promise<string | null>;
    await act(async () => {
      p = askText({
        title: "Build a page",
        message: "What kind of page?",
        value: "A dashboard",
        confirmLabel: "Build",
      });
    });
    const input = dialog()!.querySelector("input")!;
    expect(input.value).toBe("A dashboard");
    expect(document.activeElement).toBe(input);
    await type(input, "A checklist");
    await click(button("Build"));
    await expect(p).resolves.toBe("A checklist");

    await act(async () => {
      p = askText({ message: "Why?" });
    });
    await key(dialog()!, "Escape");
    await expect(p).resolves.toBeNull();
  });

  it("showToast puts a status note in the page that goes away", async () => {
    vi.useFakeTimers();
    await act(async () => showToast("Shared as a template.", 1000));
    const t = document.querySelector('[role="status"].ipd-toast')!;
    expect(t.textContent).toBe("Shared as a template.");
    await act(async () => vi.advanceTimersByTime(1100));
    expect(document.querySelector(".ipd-toast")).toBeNull();
    vi.useRealTimers();
  });
});

describe("flows that used to call window.confirm", () => {
  it("Ask: deleting a chat asks in the page; Cancel keeps it, Delete removes it", async () => {
    // Chat's list moved to the Ask sidebar (ask-rail.tsx, tested in ask-rail.test.tsx); Code keeps the list here.
    const { ChatPanel } = await import("../app/(app)/ask/chat-panel");
    api.mockImplementation(async (url: string, init?: any) => {
      if (url === "/api/chats") return { chats: [{ id: "c1", title: "Holiday rota", mode: "code" }] };
      if (url === "/api/me") return {};
      if (url.startsWith("/api/models")) return { options: [] };
      if (url === "/api/chats/c1" && init?.method === "DELETE") return {};
      throw new Error(`unexpected ${url}`);
    });
    const { el, unmount } = await render(<ChatPanel kind="code" />);
    await flush();
    const deleteFromMenu = async () => {
      await click(el.querySelector("button.ci-more")!);
      await flush();
      await click([...el.querySelectorAll('[role="menuitem"]')].find((m) => m.textContent === "Delete")!);
      await flush();
    };
    const deletes = () => api.mock.calls.filter(([u, i]) => u === "/api/chats/c1" && i?.method === "DELETE");

    await deleteFromMenu();
    expect(dialog()!.textContent).toContain("Delete this chat?");
    expect(dialog()!.textContent).toContain('"Holiday rota"');
    await click(button("Cancel"));
    await flush();
    expect(dialog()).toBeNull();
    expect(deletes()).toHaveLength(0);

    await deleteFromMenu();
    await click(button("Delete"));
    await flush();
    expect(deletes()).toHaveLength(1);
    unmount();
  });

  it("Documents: deleting a document asks in the page; Escape keeps it, Delete removes it", async () => {
    const { default: Documents } = await import("../app/(app)/documents/page");
    api.mockImplementation(async (url: string, init?: any) => {
      if (url === "/api/documents")
        return {
          documents: [
            { id: "d1", filename: "policy.pdf", status: "ready", sizeBytes: 1000, createdAt: "2026-12-01T09:00:00Z" },
          ],
        };
      if (url === "/api/documents/d1" && init?.method === "DELETE") return {};
      throw new Error(`unexpected ${url}`);
    });
    const { el, unmount } = await render(<Documents />);
    await flush();
    const del = () => el.querySelector<HTMLButtonElement>('button[aria-label="Delete policy.pdf"]')!;
    const deletes = () => api.mock.calls.filter(([u, i]) => u === "/api/documents/d1" && i?.method === "DELETE");

    await click(del());
    expect(dialog()!.querySelector("h2")!.textContent).toBe("Delete this document and its search index?");
    await key(dialog()!, "Escape");
    await flush();
    expect(deletes()).toHaveLength(0);

    await click(del());
    await click(button("Delete"));
    await flush();
    expect(deletes()).toHaveLength(1);
    unmount();
  });
});
