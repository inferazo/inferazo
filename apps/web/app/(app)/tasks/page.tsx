"use client";
import { filterTasks, type TaskStatus } from "@inferazo/bots/tasks";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "@/lib/client";
import { localDay, TaskBoard, TaskList, type TaskView } from "./board";
import { type BotRef, type Person, type TaskDraft, TaskEditor } from "./editor";

interface BoardData {
  tasks: TaskView[];
  people: Person[];
  bots: BotRef[];
  me: string;
}

/**
 * Tasks: the workspace's board. Cards for people and bots in four columns (To do, Doing, Waiting on a person, Done),
 * as a board or a list, filtered by owner and due day. A card given to a bot is worked by the bot, which moves it.
 */
export default function Tasks() {
  const [d, setD] = useState<BoardData | null>(null);
  const [err, setErr] = useState("");
  const [view, setView] = useState<"board" | "list">("board");
  const [owner, setOwner] = useState("");
  const [due, setDue] = useState("");
  const [open, setOpen] = useState<string | "new" | null>(null);
  const [busy, setBusy] = useState(false);
  const [formErr, setFormErr] = useState("");

  const load = useCallback(async () => setD(await api<BoardData>("/api/tasks")), []);
  useEffect(() => {
    load().catch((e) => setErr(e.message));
    try {
      if (localStorage.getItem("iz.tasks.view") === "list") setView("list");
    } catch {}
  }, [load]);
  // /tasks?card=<id> (from Search) opens that card once the board has it (a card from another space is not opened).
  const [linked, setLinked] = useState(false);
  useEffect(() => {
    if (!d || linked) return;
    setLinked(true);
    const card = new URLSearchParams(window.location.search).get("card");
    if (card && d.tasks.some((t) => t.id === card)) setOpen(card);
  }, [d, linked]);

  // While a bot is on a card, look again every few seconds so the card moves when the bot moves it.
  const working = !!d?.tasks.some((t) => t.run && ["queued", "running", "waiting_approval"].includes(t.run.status));
  useEffect(() => {
    if (!working) return;
    const h = setInterval(() => load().catch(() => {}), 5000);
    return () => clearInterval(h);
  }, [working, load]);

  const today = localDay();
  const shown = useMemo(
    () => filterTasks(d?.tasks ?? [], { owner: owner === "me" && d ? `person:${d.me}` : owner, due, today }),
    [d, owner, due, today],
  );

  function pickView(v: "board" | "list") {
    setView(v);
    try {
      localStorage.setItem("iz.tasks.view", v);
    } catch {}
  }

  async function move(id: string, status: TaskStatus, index?: number) {
    if (!d) return;
    setErr("");
    // Show the move at once; the server's answer (or a reload after an error) settles it.
    setD({ ...d, tasks: d.tasks.map((t) => (t.id === id ? { ...t, status } : t)) });
    try {
      await api(`/api/tasks/${id}`, { method: "PATCH", json: { status, ...(index !== undefined ? { index } : {}) } });
    } catch (e) {
      setErr((e as Error).message);
    }
    await load().catch(() => {});
  }

  async function act(fn: () => Promise<unknown>, close = true) {
    setBusy(true);
    setFormErr("");
    try {
      await fn();
      await load();
      if (close) setOpen(null);
    } catch (e) {
      setFormErr((e as Error).message);
    }
    setBusy(false);
  }
  const save = (draft: TaskDraft) =>
    act(() =>
      open === "new"
        ? api("/api/tasks", { method: "POST", json: draft })
        : api(`/api/tasks/${open}`, { method: "PATCH", json: draft }),
    );

  if (!d) return <p className="note">{err || "Loading…"}</p>;
  const current = open && open !== "new" ? (d.tasks.find((t) => t.id === open) ?? null) : null;
  return (
    <>
      <div className="row" style={{ justifyContent: "space-between" }}>
        <h1 style={{ margin: 0 }}>Tasks</h1>
        <button
          type="button"
          className="btn"
          onClick={() => {
            setFormErr("");
            setOpen("new");
          }}
        >
          New task
        </button>
      </div>
      <p className="note">
        The team's board. Give a card to a bot and it starts on it; it moves the card when it is done or needs a person.
        Bots can also add and move cards themselves (every change is in the Activity log).
      </p>
      <div className="lib-filters">
        <div className="row">
          <button
            type="button"
            className={`btn small${view === "board" ? "" : " g"}`}
            aria-pressed={view === "board"}
            onClick={() => pickView("board")}
          >
            Board
          </button>
          <button
            type="button"
            className={`btn small${view === "list" ? "" : " g"}`}
            aria-pressed={view === "list"}
            onClick={() => pickView("list")}
          >
            List
          </button>
        </div>
        <label className="sr-only" htmlFor="tasks-owner">
          Owner
        </label>
        <select id="tasks-owner" style={{ width: "auto" }} value={owner} onChange={(e) => setOwner(e.target.value)}>
          <option value="">Everyone's</option>
          <option value="me">Mine</option>
          <option value="people">People's</option>
          <option value="bots">Bots'</option>
          <option value="nobody">Nobody's yet</option>
          <optgroup label="People">
            {d.people.map((x) => (
              <option key={x.id} value={`person:${x.id}`}>
                {x.name || x.email}
              </option>
            ))}
          </optgroup>
          {d.bots.length > 0 && (
            <optgroup label="Bots">
              {d.bots.map((b) => (
                <option key={b.id} value={`bot:${b.id}`}>
                  {b.name}
                </option>
              ))}
            </optgroup>
          )}
        </select>
        <label className="sr-only" htmlFor="tasks-due">
          Due
        </label>
        <select id="tasks-due" style={{ width: "auto" }} value={due} onChange={(e) => setDue(e.target.value)}>
          <option value="">Any due day</option>
          <option value="overdue">Late</option>
          <option value="today">Due today</option>
          <option value="week">Due in the next 7 days</option>
          <option value="none">No due day</option>
        </select>
      </div>
      {err && <p className="err">{err}</p>}
      {open && (
        <TaskEditor
          key={open}
          task={current}
          people={d.people}
          bots={d.bots}
          busy={busy}
          error={formErr}
          onSave={save}
          onClose={() => setOpen(null)}
          onDelete={() => act(() => api(`/api/tasks/${open}`, { method: "DELETE" }))}
          onStart={() => act(() => api(`/api/tasks/${open}/start`, { method: "POST" }), false)}
        />
      )}
      {view === "board" ? (
        <TaskBoard tasks={shown} today={today} onMove={move} onOpen={(t) => setOpen(t.id)} />
      ) : (
        <TaskList tasks={shown} today={today} onMove={move} onOpen={(t) => setOpen(t.id)} />
      )}
    </>
  );
}
