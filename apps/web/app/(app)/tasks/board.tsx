"use client";
import { TASK_STATUS_LABEL, TASK_STATUSES, type TaskStatus } from "@inferazo/bots/tasks";
import { Bot, CalendarDays, Link2, User } from "lucide-react";
import { useState } from "react";
import { statusPill } from "@/lib/bots-ui";
import { fmtDay } from "@/lib/client";

export interface TaskLinkView {
  kind: string;
  href: string;
  label: string;
}
export interface TaskView {
  id: string;
  title: string;
  notes: string;
  status: TaskStatus;
  position: number;
  ownerType: "person" | "bot" | null;
  ownerId: string | null;
  ownerLabel: string | null;
  dueOn: string | null;
  links: TaskLinkView[];
  contactEmail: string | null;
  createdByLabel: string | null;
  createdAt: string;
  run: { id: string; status: string; result: string | null; error: string | null } | null;
  canDelete: boolean;
}

/** The viewer's own calendar day, "2026-12-31" (due days have no time zone). */
export function localDay(d = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function dueClass(t: Pick<TaskView, "dueOn" | "status">, today: string): string {
  if (!t.dueOn || t.status === "done") return "";
  return t.dueOn < today ? "rd" : t.dueOn === today ? "am" : "";
}

function Meta(p: { t: TaskView; today: string }) {
  const { t } = p;
  return (
    <div className="task-meta">
      {t.ownerLabel && (
        <span title={t.ownerType === "bot" ? "A bot owns this task" : "Owner"}>
          {t.ownerType === "bot" ? <Bot size={13} aria-hidden="true" /> : <User size={13} aria-hidden="true" />}{" "}
          {t.ownerLabel}
        </span>
      )}
      {t.dueOn && (
        <span className={dueClass(t, p.today)}>
          <CalendarDays size={13} aria-hidden="true" /> {fmtDay(`${t.dueOn}T00:00:00`)}
          {dueClass(t, p.today) === "rd" ? " (late)" : ""}
        </span>
      )}
      {t.links.length > 0 && (
        <span>
          <Link2 size={13} aria-hidden="true" /> {t.links.length}
        </span>
      )}
      {t.run && ["queued", "running", "waiting_approval"].includes(t.run.status) && statusPill(t.run.status)}
    </div>
  );
}

/**
 * The board: four columns. A card is dragged to another column or onto another card (it lands above it); the "Move"
 * menu on each card does the same without a mouse. `onMove(id, status, index?)`: no index = the end of the column.
 */
export function TaskBoard(p: {
  tasks: TaskView[];
  today?: string;
  onMove: (id: string, status: TaskStatus, index?: number) => void;
  onOpen: (t: TaskView) => void;
}) {
  const [drag, setDrag] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const today = p.today ?? localDay();
  const drop = (status: TaskStatus, index?: number) => {
    if (drag) p.onMove(drag, status, index);
    setDrag(null);
    setOver(null);
  };
  return (
    <div className="task-board">
      {TASK_STATUSES.map((s) => {
        const col = p.tasks.filter((t) => t.status === s);
        return (
          <section
            key={s}
            className={`task-col${over === s ? " over" : ""}`}
            aria-label={TASK_STATUS_LABEL[s]}
            onDragOver={(e) => {
              if (!drag) return;
              e.preventDefault();
              setOver(s);
            }}
            onDragLeave={() => setOver((o) => (o === s ? null : o))}
            onDrop={(e) => {
              e.preventDefault();
              drop(s);
            }}
          >
            <h2>
              {TASK_STATUS_LABEL[s]} <span className="note">{col.length}</span>
            </h2>
            {col.map((t, i) => (
              <article
                key={t.id}
                className={`task-card${drag === t.id ? " dragging" : ""}`}
                draggable
                data-task={t.id}
                onDragStart={(e) => {
                  e.dataTransfer?.setData("text/plain", t.id);
                  setDrag(t.id);
                }}
                onDragEnd={() => {
                  setDrag(null);
                  setOver(null);
                }}
                onDragOver={(e) => {
                  if (drag && drag !== t.id) e.preventDefault();
                }}
                onDrop={(e) => {
                  if (!drag || drag === t.id) return;
                  e.preventDefault();
                  e.stopPropagation();
                  drop(s, i);
                }}
              >
                <button type="button" className="task-open" onClick={() => p.onOpen(t)}>
                  {t.title}
                </button>
                <Meta t={t} today={today} />
                <label className="sr-only" htmlFor={`mv-${t.id}`}>
                  Move “{t.title}” to
                </label>
                <select
                  id={`mv-${t.id}`}
                  className="task-move"
                  value={t.status}
                  onChange={(e) => p.onMove(t.id, e.target.value as TaskStatus)}
                >
                  {TASK_STATUSES.map((x) => (
                    <option key={x} value={x}>
                      {TASK_STATUS_LABEL[x]}
                    </option>
                  ))}
                </select>
              </article>
            ))}
            {col.length === 0 && <p className="note task-empty">Nothing here.</p>}
          </section>
        );
      })}
    </div>
  );
}

/** The same cards as a table, soonest due first inside each status. */
export function TaskList(p: {
  tasks: TaskView[];
  today?: string;
  onMove: (id: string, status: TaskStatus) => void;
  onOpen: (t: TaskView) => void;
}) {
  const today = p.today ?? localDay();
  const rows = [...p.tasks].sort(
    (a, b) =>
      TASK_STATUSES.indexOf(a.status) - TASK_STATUSES.indexOf(b.status) ||
      (a.dueOn ?? "9999").localeCompare(b.dueOn ?? "9999") ||
      a.position - b.position,
  );
  return (
    <div className="tablewrap" style={{ overflowX: "auto" }}>
      <table>
        <thead>
          <tr>
            <th>Task</th>
            <th>Owner</th>
            <th>Due</th>
            <th>Status</th>
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 && (
            <tr>
              <td colSpan={4} className="note">
                No tasks match.
              </td>
            </tr>
          )}
          {rows.map((t) => (
            <tr key={t.id} data-task={t.id}>
              <td>
                <button type="button" className="task-open" onClick={() => p.onOpen(t)}>
                  {t.title}
                </button>
              </td>
              <td>
                {t.ownerLabel ? (
                  <>
                    {t.ownerLabel}
                    {t.ownerType === "bot" && <span className="note"> (bot)</span>}
                  </>
                ) : (
                  <span className="note">Nobody</span>
                )}
              </td>
              <td className={dueClass(t, today)}>{t.dueOn ? fmtDay(`${t.dueOn}T00:00:00`) : "—"}</td>
              <td>
                <select
                  aria-label={`Status of “${t.title}”`}
                  value={t.status}
                  onChange={(e) => p.onMove(t.id, e.target.value as TaskStatus)}
                >
                  {TASK_STATUSES.map((x) => (
                    <option key={x} value={x}>
                      {TASK_STATUS_LABEL[x]}
                    </option>
                  ))}
                </select>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
