"use client";
import { TASK_STATUS_LABEL, TASK_STATUSES, type TaskStatus } from "@inferazo/bots/tasks";
import Link from "next/link";
import { useState } from "react";
import { statusPill } from "@/lib/bots-ui";
import type { TaskLinkView, TaskView } from "./board";

export interface Person {
  id: string;
  name: string;
  email: string;
}
export interface BotRef {
  id: string;
  name: string;
  enabled: boolean;
}
export interface TaskDraft {
  title: string;
  notes: string;
  status: TaskStatus;
  owner: { type: "person" | "bot"; id: string } | null;
  dueOn: string | null;
  links: { href: string; label: string }[];
  contactEmail: string | null;
}

const ownerValue = (t: Pick<TaskView, "ownerType" | "ownerId"> | null) =>
  t?.ownerType && t.ownerId ? `${t.ownerType}:${t.ownerId}` : "";

/**
 * One card, opened: its fields, its links and, for a bot's card, what the bot's run said. `task` null = a new card.
 * Save sends only what the form holds; Delete asks once more in place (no browser dialog).
 */
export function TaskEditor(p: {
  task: TaskView | null;
  people: Person[];
  bots: BotRef[];
  busy?: boolean;
  error?: string;
  onSave: (d: TaskDraft) => void;
  onDelete?: () => void;
  onStart?: () => void;
  onClose: () => void;
}) {
  const t = p.task;
  const [title, setTitle] = useState(t?.title ?? "");
  const [notes, setNotes] = useState(t?.notes ?? "");
  const [status, setStatus] = useState<TaskStatus>(t?.status ?? "todo");
  const [owner, setOwner] = useState(ownerValue(t));
  const [dueOn, setDueOn] = useState(t?.dueOn ?? "");
  const [links, setLinks] = useState<TaskLinkView[]>(t?.links ?? []);
  const [newLink, setNewLink] = useState("");
  const [contact, setContact] = useState(t?.contactEmail ?? "");
  const [sure, setSure] = useState(false);

  const toBot = owner.startsWith("bot:");
  const willStart = toBot && status === "todo" && owner !== ownerValue(t);
  const running = !!t?.run && ["queued", "running", "waiting_approval"].includes(t.run.status);

  function addLink() {
    const href = newLink.trim();
    if (!href) return;
    if (links.some((l) => l.href === href)) return setNewLink("");
    setLinks([...links, { kind: "", href, label: "" }]);
    setNewLink("");
  }
  function save(e: React.FormEvent) {
    e.preventDefault();
    const [type, ...rest] = owner.split(":");
    const typed = newLink.trim();
    const pending = typed && !links.some((l) => l.href === typed) ? [{ href: typed, label: "" }] : [];
    p.onSave({
      title,
      notes,
      status,
      owner: owner ? { type: type as "person" | "bot", id: rest.join(":") } : null,
      dueOn: dueOn || null,
      links: [...links.map((l) => ({ href: l.href, label: l.label })), ...pending],
      contactEmail: contact.trim() || null,
    });
  }

  return (
    <form className="card task-editor" onSubmit={save} aria-label={t ? "Task" : "New task"}>
      <div className="row" style={{ justifyContent: "space-between" }}>
        <b>{t ? "Task" : "New task"}</b>
        <button type="button" className="btn g small" onClick={p.onClose}>
          Close
        </button>
      </div>
      <label htmlFor="task-title">Title</label>
      <input id="task-title" value={title} maxLength={200} required onChange={(e) => setTitle(e.target.value)} />
      <label htmlFor="task-notes">Notes</label>
      <textarea id="task-notes" rows={5} value={notes} maxLength={10000} onChange={(e) => setNotes(e.target.value)} />
      <div className="task-fields">
        <div>
          <label htmlFor="task-owner">Owner</label>
          <select id="task-owner" value={owner} onChange={(e) => setOwner(e.target.value)}>
            <option value="">Nobody yet</option>
            <optgroup label="People">
              {p.people.map((x) => (
                <option key={x.id} value={`person:${x.id}`}>
                  {x.name || x.email}
                </option>
              ))}
            </optgroup>
            {p.bots.length > 0 && (
              <optgroup label="Bots">
                {p.bots.map((b) => (
                  <option key={b.id} value={`bot:${b.id}`} disabled={!b.enabled}>
                    {b.name}
                    {b.enabled ? "" : " (switched off)"}
                  </option>
                ))}
              </optgroup>
            )}
          </select>
        </div>
        <div>
          <label htmlFor="task-due">Due</label>
          <input id="task-due" type="date" value={dueOn} onChange={(e) => setDueOn(e.target.value)} />
        </div>
        <div>
          <label htmlFor="task-status">Status</label>
          <select id="task-status" value={status} onChange={(e) => setStatus(e.target.value as TaskStatus)}>
            {TASK_STATUSES.map((x) => (
              <option key={x} value={x}>
                {TASK_STATUS_LABEL[x]}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="task-contact">About (a contact's email)</label>
          <input
            id="task-contact"
            type="email"
            value={contact}
            placeholder="name@example.com"
            onChange={(e) => setContact(e.target.value)}
          />
        </div>
      </div>
      {willStart && (
        <p className="note">The bot starts on this as soon as you save, and moves the card when it is done.</p>
      )}
      <label htmlFor="task-link">Links (a chat, a page, a doc or a web address)</label>
      {links.length > 0 && (
        <ul className="task-links">
          {links.map((l, i) => (
            <li key={l.href}>
              {l.href.startsWith("/") ? (
                <Link href={l.href}>{l.label || l.href}</Link>
              ) : (
                <a href={l.href} target="_blank" rel="noreferrer noopener">
                  {l.label || l.href}
                </a>
              )}
              <button
                type="button"
                className="linkb"
                aria-label={`Remove link ${l.label || l.href}`}
                onClick={() => setLinks(links.filter((_, j) => j !== i))}
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="row">
        <input
          id="task-link"
          style={{ flex: 1, minWidth: 0 }}
          value={newLink}
          placeholder="Paste an address"
          onChange={(e) => setNewLink(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              addLink();
            }
          }}
        />
        <button type="button" className="btn g small" onClick={addLink}>
          Add link
        </button>
      </div>
      {t?.run && (
        <div className="task-run">
          <div className="row">
            <b>{t.ownerLabel ?? "Bot"}'s run</b> {statusPill(t.run.status)}
            {t.run.status === "waiting_approval" && <Link href="/approvals">Open Approvals</Link>}
          </div>
          {(t.run.result || t.run.error) && <p className="approval-detail">{t.run.result ?? t.run.error}</p>}
        </div>
      )}
      {p.error && <p className="err">{p.error}</p>}
      <div className="row" style={{ marginTop: 12 }}>
        <button type="submit" className="btn" disabled={p.busy}>
          {p.busy ? "Saving…" : t ? "Save" : "Add task"}
        </button>
        {t && p.onStart && t.ownerType === "bot" && !running && (
          <button type="button" className="btn g" disabled={p.busy} onClick={p.onStart}>
            {t.run ? "Have the bot do it again" : "Have the bot start"}
          </button>
        )}
        {t?.canDelete &&
          p.onDelete &&
          (sure ? (
            <>
              <button type="button" className="btn g rd" disabled={p.busy} onClick={p.onDelete}>
                Yes, delete it
              </button>
              <button type="button" className="btn g" onClick={() => setSure(false)}>
                Keep it
              </button>
            </>
          ) : (
            <button type="button" className="btn g" onClick={() => setSure(true)}>
              Delete
            </button>
          ))}
      </div>
      {t && (
        <p className="note" style={{ marginTop: 8 }}>
          Added by {t.createdByLabel ?? "someone"}.
        </p>
      )}
    </form>
  );
}
