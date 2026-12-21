import { describe, expect, it } from "vitest";
import { visibleTools } from "../src/policy";
import {
  appendNote,
  cleanDay,
  cleanLink,
  cleanTaskFields,
  filterTasks,
  settleTask,
  TaskInputError,
  taskInstruction,
} from "../src/task-rules";
import { TASKS_TOOLS } from "../src/tasks";

describe("task board rules", () => {
  it("bots' tools: listing reads, adding and changing write, and nothing names a tenant, bot or run", () => {
    expect(TASKS_TOOLS.map((t) => [t.name, t.effect])).toEqual([
      ["tasks.list", "read"],
      ["tasks.create", "write"],
      ["tasks.update", "write"],
    ]);
    for (const t of TASKS_TOOLS) {
      const props = Object.keys((t.inputSchema as any).properties ?? {});
      expect(props.filter((p) => /tenant|bot|run/i.test(p))).toEqual([]);
    }
    // Scoped like any other tool: no scope, no tools; read-only scope, only the list.
    expect(visibleTools({ scopes: {} }, TASKS_TOOLS)).toEqual([]);
    expect(visibleTools({ scopes: { tasks: "read" } }, TASKS_TOOLS).map((t) => t.name)).toEqual(["tasks.list"]);
    expect(visibleTools({ scopes: { tasks: "read_write" } }, TASKS_TOOLS)).toHaveLength(3);
  });

  it("checks a card's fields and says what is wrong in a sentence", () => {
    expect(cleanTaskFields({ title: "  Call   Ana ", due: "2026-12-31", status: "waiting" })).toEqual({
      title: "Call Ana",
      dueOn: "2026-12-31",
      status: "waiting",
    });
    expect(cleanTaskFields({ dueOn: "", contactEmail: " Ana@Example.COM " })).toEqual({
      dueOn: null,
      contactEmail: "ana@example.com",
    });
    expect(cleanTaskFields({})).toEqual({});
    expect(() => cleanTaskFields({ title: " " })).toThrow(TaskInputError);
    expect(() => cleanTaskFields({ title: "x".repeat(201) })).toThrow(/under 200/);
    expect(() => cleanTaskFields({ status: "blocked" })).toThrow(/todo, doing, waiting, done/);
    expect(() => cleanTaskFields({ due: "2026-02-30" })).toThrow(/day like/);
    expect(() => cleanTaskFields({ contactEmail: "not an address" })).toThrow(/email/);
    expect(() => cleanTaskFields({ links: Array(11).fill("/pages/a") })).toThrow(/up to 10/);
    expect(cleanDay("2028-02-29")).toBe("2028-02-29");
    expect(cleanDay("31/12/2026")).toBeNull();
  });

  it("links are pages in the app or web addresses, never scripts", () => {
    expect(cleanLink("/pages/abc")).toEqual({ kind: "page", href: "/pages/abc", label: "Page" });
    expect(cleanLink({ href: "/ask?chat=c1", label: "Lease questions" })).toEqual({
      kind: "chat",
      href: "/ask?chat=c1",
      label: "Lease questions",
    });
    expect(cleanLink("https://app.example/ask/library/docs/d1", "https://app.example").kind).toBe("doc");
    expect(cleanLink("https://example.com/a b")).toMatchObject({ kind: "web", label: "example.com" });
    for (const bad of ["javascript:alert(1)", "//evil.example/x", "data:text/html,x", "ftp://x.example", "pages/abc"])
      expect(() => cleanLink(bad), bad).toThrow(TaskInputError);
  });

  it("a card follows its run only until someone moves it", () => {
    // Handed to a bot: Doing, then the run's end decides.
    expect(settleTask({ status: "doing", runSeen: "queued" }, "running")).toBeNull();
    expect(settleTask({ status: "doing", runSeen: "queued" }, "done")).toEqual({ status: "done", runSeen: "final" });
    expect(settleTask({ status: "doing", runSeen: "queued" }, "failed")).toEqual({
      status: "waiting",
      runSeen: "final",
    });
    // Waiting for an approval is waiting on a person; approved, it is Doing again, and its end still counts.
    expect(settleTask({ status: "doing", runSeen: "queued" }, "waiting_approval")).toEqual({
      status: "waiting",
      runSeen: "waiting_approval",
    });
    expect(settleTask({ status: "waiting", runSeen: "waiting_approval" }, "running")).toEqual({
      status: "doing",
      runSeen: "running",
    });
    expect(settleTask({ status: "waiting", runSeen: "waiting_approval" }, "stopped")).toEqual({
      status: "waiting",
      runSeen: "final",
    });
    // The bot said "waiting" itself, or a person dragged the card: the run ending leaves it there.
    expect(settleTask({ status: "waiting", runSeen: "moved" }, "done")).toEqual({ runSeen: "final" });
    expect(settleTask({ status: "doing", runSeen: "moved" }, "done")).toEqual({ runSeen: "final" });
    expect(settleTask({ status: "doing", runSeen: "moved" }, "running")).toBeNull();
    expect(settleTask({ status: "doing", runSeen: "final" }, "done")).toBeNull();
  });

  it("filters by owner and due day", () => {
    const list = [
      { id: 1, ownerType: "person", ownerId: "u1", dueOn: "2026-12-16", status: "todo" },
      { id: 2, ownerType: "bot", ownerId: "b1", dueOn: "2026-12-17", status: "doing" },
      { id: 3, ownerType: null, ownerId: null, dueOn: null, status: "todo" },
      { id: 4, ownerType: "person", ownerId: "u2", dueOn: "2026-12-10", status: "done" },
      { id: 5, ownerType: "bot", ownerId: "b2", dueOn: "2026-12-23", status: "todo" },
    ];
    const ids = (f: Parameters<typeof filterTasks>[1]) =>
      filterTasks(list, { today: "2026-12-17", ...f }).map((t) => t.id);
    expect(ids({})).toEqual([1, 2, 3, 4, 5]);
    expect(ids({ owner: "person:u1" })).toEqual([1]);
    expect(ids({ owner: "bots" })).toEqual([2, 5]);
    expect(ids({ owner: "people" })).toEqual([1, 4]);
    expect(ids({ owner: "nobody" })).toEqual([3]);
    expect(ids({ due: "overdue" })).toEqual([1]); // a finished card is never late
    expect(ids({ due: "today" })).toEqual([2]);
    expect(ids({ due: "week" })).toEqual([2, 5]);
    expect(ids({ due: "none" })).toEqual([3]);
    expect(ids({ owner: "bots", due: "today" })).toEqual([2]);
  });

  it("tells the bot the task, its id and how to move the card; notes get a dated line", () => {
    const text = taskInstruction({
      id: "t-1",
      title: "Chase invoice 4471",
      notes: "Ana asked twice.",
      dueOn: "2026-12-20",
      links: [{ kind: "page", href: "/pages/p1", label: "Aged debt" }],
    });
    expect(text).toContain("Task: Chase invoice 4471");
    expect(text).toContain("Notes:\nAna asked twice.");
    expect(text).toContain("Due: 2026-12-20");
    expect(text).toContain("Aged debt (/pages/p1)");
    expect(text).toContain("Task id: t-1");
    expect(text).toMatch(/tasks\.update.*"done"/s);
    expect(taskInstruction({ id: "t", title: "x", notes: "", dueOn: null, links: [] })).not.toContain("Notes:");
    const now = new Date("2026-12-17T10:00:00Z");
    expect(appendNote("", "Kimi", " Sent the\nreminder. ", now)).toBe("17 Dec, Kimi: Sent the reminder.");
    expect(appendNote("First.", "Kimi", "Second.", now)).toBe("First.\n\n17 Dec, Kimi: Second.");
    expect(appendNote("x".repeat(10_000), "Kimi", "end", now)).toHaveLength(10_000);
  });
});
