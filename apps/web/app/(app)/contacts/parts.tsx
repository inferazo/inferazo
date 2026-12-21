"use client";
import { CONTACT_KINDS, type ContactKind } from "@inferazo/bots/contacts";
import { Bot, CalendarDays, Mail, MessageSquare, SquareKanban } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { fmtDate, plural } from "@/lib/client";

export interface ContactView {
  id: string;
  kind: ContactKind;
  name: string;
  email: string | null;
  phone: string | null;
  company: string | null;
  tags: string[];
  notes: string;
  source: string;
  createdByLabel: string | null;
  canDelete: boolean;
}
export interface TimelineItem {
  kind: "task" | "botmail" | "meeting" | "chat" | "email";
  at: string;
  title: string;
  detail: string;
  href: string | null;
}
export interface ContactDraft {
  kind: ContactKind;
  name: string;
  email: string | null;
  phone: string | null;
  company: string | null;
  tags: string[];
  notes: string;
}
export interface ImportRowView {
  name: string;
  email: string | null;
  phone?: string | null;
  company?: string | null;
  tags?: string[];
}
export interface ImportView {
  id: string;
  source: string;
  sourceLabel: string;
  status: string;
  rowCount: number;
  added: number;
  merged: number;
  requestedByLabel: string | null;
  createdAt: string;
  rows: ImportRowView[];
}

const SOURCE: Record<string, string> = {
  manual: "typed in",
  csv: "a CSV file",
  mailbox: "a mailbox's senders",
  bot: "a bot",
};

/** One contact's fields. `contact` null = a new one. Delete asks once more in place (no browser dialog). */
export function ContactForm(p: {
  contact: ContactView | null;
  busy?: boolean;
  error?: string;
  onSave: (d: ContactDraft) => void;
  onDelete?: () => void;
  onClose: () => void;
}) {
  const c = p.contact;
  const [kind, setKind] = useState<ContactKind>(c?.kind ?? "person");
  const [name, setName] = useState(c?.name ?? "");
  const [email, setEmail] = useState(c?.email ?? "");
  const [phone, setPhone] = useState(c?.phone ?? "");
  const [company, setCompany] = useState(c?.company ?? "");
  const [tags, setTags] = useState((c?.tags ?? []).join(", "));
  const [notes, setNotes] = useState(c?.notes ?? "");
  const [sure, setSure] = useState(false);
  return (
    <form
      className="card task-editor"
      aria-label={c ? "Contact" : "New contact"}
      onSubmit={(e) => {
        e.preventDefault();
        p.onSave({
          kind,
          name,
          email: email.trim() || null,
          phone: phone.trim() || null,
          company: company.trim() || null,
          tags: tags
            .split(/[,;]/)
            .map((t) => t.trim())
            .filter(Boolean),
          notes,
        });
      }}
    >
      <div className="row" style={{ justifyContent: "space-between" }}>
        <b>{c ? "Contact" : "New contact"}</b>
        <button type="button" className="btn g small" onClick={p.onClose}>
          Close
        </button>
      </div>
      <div className="task-fields">
        <div>
          <label htmlFor="contact-name">Name</label>
          <input id="contact-name" value={name} maxLength={200} required onChange={(e) => setName(e.target.value)} />
        </div>
        <div>
          <label htmlFor="contact-kind">Kind</label>
          <select id="contact-kind" value={kind} onChange={(e) => setKind(e.target.value as ContactKind)}>
            {CONTACT_KINDS.map((k) => (
              <option key={k} value={k}>
                {k === "person" ? "Person" : "Company"}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="contact-email">Email</label>
          <input id="contact-email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
        </div>
        <div>
          <label htmlFor="contact-phone">Phone</label>
          <input id="contact-phone" type="tel" value={phone} onChange={(e) => setPhone(e.target.value)} />
        </div>
        <div>
          <label htmlFor="contact-company">Company</label>
          <input id="contact-company" value={company} maxLength={200} onChange={(e) => setCompany(e.target.value)} />
        </div>
        <div>
          <label htmlFor="contact-tags">Tags (commas between them)</label>
          <input id="contact-tags" value={tags} onChange={(e) => setTags(e.target.value)} />
        </div>
      </div>
      <label htmlFor="contact-notes">Notes</label>
      <textarea
        id="contact-notes"
        rows={4}
        value={notes}
        maxLength={10000}
        onChange={(e) => setNotes(e.target.value)}
      />
      {p.error && <p className="err">{p.error}</p>}
      <div className="row" style={{ marginTop: 12 }}>
        <button type="submit" className="btn" disabled={p.busy}>
          {p.busy ? "Saving…" : c ? "Save" : "Add contact"}
        </button>
        {c?.canDelete &&
          p.onDelete &&
          (sure ? (
            <>
              <button type="button" className="btn g rd" disabled={p.busy} onClick={p.onDelete}>
                Yes, delete this contact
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
      {c && (
        <p className="note" style={{ marginTop: 8 }}>
          Came from {SOURCE[c.source] ?? c.source}
          {c.createdByLabel ? `, added by ${c.createdByLabel}` : ""}.
        </p>
      )}
    </form>
  );
}

const ICON = { task: SquareKanban, botmail: Bot, meeting: CalendarDays, chat: MessageSquare, email: Mail };
const KIND_WORD = { task: "Task", botmail: "Bot mail", meeting: "Meeting", chat: "Chat", email: "Email" };

/**
 * What the workspace holds about one address, newest first. Mail in connected mailboxes is looked up only when the
 * person asks (`onLoadMail`), as them; `mail` null = not asked yet.
 */
export function Timeline(p: {
  items: TimelineItem[];
  hasEmail: boolean;
  mail: { emails: TimelineItem[]; mailboxes: string[]; errors: string[] } | null;
  mailBusy?: boolean;
  onLoadMail: () => void;
}) {
  const all = [...p.items, ...(p.mail?.emails ?? [])].sort((a, b) => b.at.localeCompare(a.at));
  return (
    <section className="card" aria-label="Timeline">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <b>Timeline</b>
        {p.hasEmail && !p.mail && (
          <button type="button" className="btn g small" disabled={p.mailBusy} onClick={p.onLoadMail}>
            {p.mailBusy ? "Looking…" : "Look in connected mailboxes"}
          </button>
        )}
      </div>
      {!p.hasEmail && <p className="note">Add an email address to tie tasks, mail and chats to this contact.</p>}
      {p.mail && (
        <p className="note">
          {p.mail.mailboxes.length === 0
            ? "No connected mailbox you may read."
            : `Looked in ${p.mail.mailboxes.join(", ")}: ${plural(p.mail.emails.length, "email")}.`}
          {p.mail.errors.map((e) => (
            <span key={e} className="rd">
              {" "}
              {e}
            </span>
          ))}
        </p>
      )}
      {all.length === 0 ? (
        <p className="note">Nothing yet.</p>
      ) : (
        <ul className="contact-timeline">
          {all.map((it, i) => {
            const Icon = ICON[it.kind];
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: items have no id and the list is replaced whole
              <li key={`${it.kind}-${it.at}-${i}`}>
                <Icon size={15} aria-hidden="true" />
                <div>
                  <div>
                    <span className="note">{KIND_WORD[it.kind]} · </span>
                    {it.href ? <Link href={it.href}>{it.title}</Link> : it.title}
                  </div>
                  <div className="note">
                    {it.detail}
                    {it.at ? ` · ${fmtDate(it.at)}` : ""}
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

/**
 * One waiting import: who would be added, with a tick per row. An admin approves the ticked rows or turns the
 * import down; anyone else sees that it waits for an admin.
 */
export function ImportCard(p: {
  imp: ImportView;
  canApprove: boolean;
  onDecide: (decision: "approve" | "reject", skip: string[]) => Promise<void>;
}) {
  const { imp } = p;
  const [skip, setSkip] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const keyOf = (r: ImportRowView) => r.email ?? r.name.toLowerCase();
  async function decide(d: "approve" | "reject") {
    setBusy(true);
    setErr("");
    try {
      await p.onDecide(d, skip);
    } catch (e) {
      setErr((e as Error).message);
    }
    setBusy(false);
  }
  const from = imp.source === "csv" ? `the file ${imp.sourceLabel}` : `the senders of ${imp.sourceLabel}`;
  if (imp.status !== "pending")
    return (
      <p className="note">
        {imp.status === "approved"
          ? `Imported from ${from}: ${imp.added} added, ${imp.merged} filled in.`
          : `An import from ${from} was turned down.`}{" "}
        {fmtDate(imp.createdAt)}
      </p>
    );
  return (
    <div className="card" data-import={imp.id}>
      <b>
        {plural(imp.rowCount, "contact")} from {from}
      </b>
      <p className="note">
        Asked for by {imp.requestedByLabel ?? "someone"}.{" "}
        {p.canApprove
          ? "Untick anyone to leave out. An address already in the list is not added twice: its empty fields are filled in."
          : "Waiting for an admin to approve it; nothing is added until then."}
      </p>
      <div className="tablewrap" style={{ overflow: "auto", maxHeight: 320 }}>
        <table>
          <thead>
            <tr>
              {p.canApprove && <th>Add</th>}
              <th>Name</th>
              <th>Email</th>
              <th>Company</th>
              <th>Phone</th>
            </tr>
          </thead>
          <tbody>
            {imp.rows.map((r) => (
              <tr key={keyOf(r)}>
                {p.canApprove && (
                  <td>
                    <input
                      type="checkbox"
                      aria-label={`Add ${r.name}`}
                      checked={!skip.includes(keyOf(r))}
                      onChange={(e) =>
                        setSkip(e.target.checked ? skip.filter((s) => s !== keyOf(r)) : [...skip, keyOf(r)])
                      }
                    />
                  </td>
                )}
                <td>{r.name}</td>
                <td>{r.email ?? "—"}</td>
                <td>{r.company ?? "—"}</td>
                <td>{r.phone ?? "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {imp.rows.length < imp.rowCount && <p className="note">Showing the first {imp.rows.length}.</p>}
      {err && <p className="err">{err}</p>}
      {p.canApprove && (
        <div className="row" style={{ marginTop: 10 }}>
          <button type="button" className="btn" disabled={busy} onClick={() => decide("approve")}>
            {busy ? "Working…" : `Add ${imp.rowCount - skip.length} of ${imp.rowCount}`}
          </button>
          <button type="button" className="btn g" disabled={busy} onClick={() => decide("reject")}>
            Turn down
          </button>
        </div>
      )}
    </div>
  );
}
