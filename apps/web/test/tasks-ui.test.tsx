// @vitest-environment happy-dom

import { act } from "react";
import { describe, expect, it, vi } from "vitest";
import { dueClass, TaskBoard, TaskList, type TaskView } from "../app/(app)/tasks/board";
import { type TaskDraft, TaskEditor } from "../app/(app)/tasks/editor";
import { click, render, type } from "./dom";

vi.mock("next/link", () => ({ default: (p: any) => <a href={p.href}>{p.children}</a> }));

const card = (o: Partial<TaskView>): TaskView => ({
  id: "t1",
  title: "Chase invoice 4471",
  notes: "",
  status: "todo",
  position: 0,
  ownerType: null,
  ownerId: null,
  ownerLabel: null,
  dueOn: null,
  links: [],
  contactEmail: null,
  createdByLabel: "dora@example.com",
  createdAt: "2026-12-17T08:00:00Z",
  run: null,
  canDelete: true,
  ...o,
});
const tasks = [
  card({ id: "t1", dueOn: "2026-12-10" }),
  card({ id: "t2", title: "Draft the renewal", status: "todo", position: 1 }),
  card({
    id: "t3",
    title: "Weekly figures",
    status: "doing",
    ownerType: "bot",
    ownerId: "b1",
    ownerLabel: "Kimi",
    run: { id: "r1", status: "running", result: null, error: null },
  }),
];
const people = [{ id: "u1", name: "Dora", email: "dora@example.com" }];
const bots = [
  { id: "b1", name: "Kimi", enabled: true },
  { id: "b2", name: "Off bot", enabled: false },
];

describe("Tasks: board and list", () => {
  it("shows four columns with their cards, a late mark and a bot's running run", async () => {
    const { el, unmount } = await render(
      <TaskBoard tasks={tasks} today="2026-12-17" onMove={() => {}} onOpen={() => {}} />,
    );
    const cols = [...el.querySelectorAll("section")];
    expect(cols.map((c) => c.getAttribute("aria-label"))).toEqual(["To do", "Doing", "Waiting on a person", "Done"]);
    expect([...cols[0]!.querySelectorAll("article")].map((a) => a.dataset.task)).toEqual(["t1", "t2"]);
    expect(cols[0]!.textContent).toContain("(late)");
    expect(cols[1]!.textContent).toContain("Kimi");
    expect(cols[1]!.textContent).toContain("running");
    expect(cols[3]!.textContent).toContain("Nothing here.");
    expect(dueClass({ dueOn: "2026-12-10", status: "done" }, "2026-12-17")).toBe("");
    unmount();
  });

  it("dragging a card onto another puts it above it; onto a column, at its end; the menu moves without a mouse", async () => {
    const moves: unknown[][] = [];
    const { el, unmount } = await render(
      <TaskBoard tasks={tasks} today="2026-12-17" onMove={(...a) => void moves.push(a)} onOpen={() => {}} />,
    );
    const fire = async (target: Element, name: string) =>
      act(async () => {
        target.dispatchEvent(new Event(name, { bubbles: true, cancelable: true }));
      });
    const cardOf = (id: string) => el.querySelector(`article[data-task=${id}]`)!;
    await fire(cardOf("t2"), "dragstart");
    await fire(cardOf("t1"), "drop");
    expect(moves[0]).toEqual(["t2", "todo", 0]);
    await fire(cardOf("t1"), "dragstart");
    await fire(el.querySelector('section[aria-label="Done"]')!, "drop");
    expect(moves[1]).toEqual(["t1", "done", undefined]);
    const select = cardOf("t2").querySelector("select")!;
    await act(async () => {
      select.value = "waiting";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(moves[2]).toEqual(["t2", "waiting"]);
    unmount();
  });

  it("the list puts the soonest due first inside each status and opens a card", async () => {
    const opened: string[] = [];
    const { el, unmount } = await render(
      <TaskList
        tasks={[card({ id: "a", dueOn: null }), card({ id: "b", dueOn: "2026-12-20" }), ...tasks.slice(2)]}
        onMove={() => {}}
        onOpen={(t) => void opened.push(t.id)}
      />,
    );
    expect([...el.querySelectorAll<HTMLElement>("tbody tr")].map((r) => r.dataset.task)).toEqual(["b", "a", "t3"]);
    await click(el.querySelector("tbody button")!);
    expect(opened).toEqual(["b"]);
    unmount();
  });
});

describe("Tasks: an opened card", () => {
  it("a new card for a bot says the bot starts on save, and sends owner, due day and links", async () => {
    const saved: TaskDraft[] = [];
    const { el, unmount } = await render(
      <TaskEditor task={null} people={people} bots={bots} onSave={(d) => void saved.push(d)} onClose={() => {}} />,
    );
    await type(el.querySelector<HTMLInputElement>("#task-title")!, "Weekly figures");
    const owner = el.querySelector<HTMLSelectElement>("#task-owner")!;
    expect([...owner.querySelectorAll("option")].find((o) => o.value === "bot:b2")!.disabled).toBe(true);
    await act(async () => {
      owner.value = "bot:b1";
      owner.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(el.textContent).toContain("The bot starts on this as soon as you save");
    await type(el.querySelector<HTMLInputElement>("#task-due")!, "2026-12-24");
    await type(el.querySelector<HTMLInputElement>("#task-link")!, "/pages/p1");
    await click([...el.querySelectorAll("button")].find((b) => b.textContent === "Add link")!);
    await act(async () => {
      el.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(saved).toEqual([
      {
        title: "Weekly figures",
        notes: "",
        status: "todo",
        owner: { type: "bot", id: "b1" },
        dueOn: "2026-12-24",
        links: [{ href: "/pages/p1", label: "" }],
        contactEmail: null,
      },
    ]);
    unmount();
  });

  it("shows what the bot's run said; delete asks once more in the page", async () => {
    let deleted = 0;
    const done = card({
      id: "t3",
      status: "done",
      ownerType: "bot",
      ownerId: "b1",
      ownerLabel: "Kimi",
      run: { id: "r1", status: "done", result: "Sent the figures to the room.", error: null },
    });
    const { el, unmount } = await render(
      <TaskEditor
        task={done}
        people={people}
        bots={bots}
        onSave={() => {}}
        onClose={() => {}}
        onStart={() => {}}
        onDelete={() => void deleted++}
      />,
    );
    expect(el.textContent).toContain("Kimi's run");
    expect(el.textContent).toContain("Sent the figures to the room.");
    const btn = (t: string) => [...el.querySelectorAll("button")].find((b) => b.textContent === t);
    expect(btn("Have the bot do it again")).toBeTruthy();
    await click(btn("Delete")!);
    expect(deleted).toBe(0);
    await click(btn("Yes, delete it")!);
    expect(deleted).toBe(1);
    unmount();
  });
});
