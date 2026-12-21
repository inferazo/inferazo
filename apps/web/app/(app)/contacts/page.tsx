"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, plural } from "@/lib/client";
import {
  type ContactDraft,
  ContactForm,
  type ContactView,
  ImportCard,
  type ImportView,
  Timeline,
  type TimelineItem,
} from "./parts";

interface ListData {
  contacts: ContactView[];
  tags: string[];
  pendingImports: number;
  canApprove: boolean;
}
interface ImportsData {
  imports: ImportView[];
  mailboxes: { id: string; name: string }[];
  canApprove: boolean;
}
type MailData = { emails: TimelineItem[]; mailboxes: string[]; errors: string[] };

/**
 * Contacts: people and companies the office deals with. A simple list with search and tags, one contact's fields and
 * its timeline (tasks, mail, meetings and chats tied to its address), and imports from a CSV file or a connected
 * mailbox's senders that an admin approves. Nothing here sends anything.
 */
export default function Contacts() {
  const [d, setD] = useState<ListData | null>(null);
  const [q, setQ] = useState("");
  const [tag, setTag] = useState("");
  const [err, setErr] = useState("");
  const [open, setOpen] = useState<string | "new" | null>(null);
  const [detail, setDetail] = useState<{ contact: ContactView; timeline: TimelineItem[] } | null>(null);
  const [mail, setMail] = useState<MailData | null>(null);
  const [mailBusy, setMailBusy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [formErr, setFormErr] = useState("");
  const [imports, setImports] = useState<ImportsData | null>(null);
  const [showImports, setShowImports] = useState(false);
  const [importMsg, setImportMsg] = useState("");
  const [importErr, setImportErr] = useState("");
  const [box, setBox] = useState("");
  const file = useRef<HTMLInputElement>(null);

  const load = useCallback(
    async () => setD(await api<ListData>(`/api/contacts?q=${encodeURIComponent(q)}&tag=${encodeURIComponent(tag)}`)),
    [q, tag],
  );
  useEffect(() => {
    const h = setTimeout(() => load().catch((e) => setErr(e.message)), 200);
    return () => clearTimeout(h);
  }, [load]);
  // /contacts?id=<id> (from Search) opens that contact.
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, on arrival
  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get("id");
    if (id) void openContact(id);
  }, []);
  const loadImports = useCallback(async () => setImports(await api<ImportsData>("/api/contacts/imports")), []);

  async function openContact(id: string) {
    setOpen(id);
    setDetail(null);
    setMail(null);
    setFormErr("");
    try {
      setDetail(await api(`/api/contacts/${id}`));
    } catch (e) {
      setFormErr((e as Error).message);
    }
  }
  async function act(fn: () => Promise<unknown>) {
    setBusy(true);
    setFormErr("");
    try {
      await fn();
      await load();
      setOpen(null);
    } catch (e) {
      setFormErr((e as Error).message);
    }
    setBusy(false);
  }
  const save = (draft: ContactDraft) =>
    act(() =>
      open === "new"
        ? api("/api/contacts", { method: "POST", json: draft })
        : api(`/api/contacts/${open}`, { method: "PATCH", json: draft }),
    );
  async function loadMail() {
    setMailBusy(true);
    try {
      setMail(await api<MailData>(`/api/contacts/${open}/mail`));
    } catch (e) {
      setMail({ emails: [], mailboxes: [], errors: [(e as Error).message] });
    }
    setMailBusy(false);
  }

  async function toggleImports() {
    setShowImports(!showImports);
    setImportErr("");
    setImportMsg("");
    if (!showImports) await loadImports().catch((e) => setImportErr(e.message));
  }
  async function prepared(fn: () => Promise<{ import: ImportView; skipped: string[] }>) {
    setImportErr("");
    setImportMsg("");
    try {
      const r = await fn();
      setImportMsg(
        `${plural(r.import.rowCount, "contact")} read.${r.skipped.length ? ` Left out: ${r.skipped.join("; ")}.` : ""}`,
      );
      await loadImports();
      await load();
    } catch (e) {
      setImportErr((e as Error).message);
    }
  }
  async function pickFile(f: File | undefined) {
    if (!f) return;
    const text = await f.text();
    await prepared(() =>
      api("/api/contacts/imports", { method: "POST", json: { source: "csv", filename: f.name, text } }),
    );
    if (file.current) file.current.value = "";
  }

  if (!d) return <p className="note">{err || "Loading…"}</p>;
  return (
    <>
      <div className="row" style={{ justifyContent: "space-between" }}>
        <h1 style={{ margin: 0 }}>Contacts</h1>
        <div className="row">
          <button type="button" className="btn g" aria-expanded={showImports} onClick={toggleImports}>
            Import{d.pendingImports ? ` (${d.pendingImports} waiting)` : ""}
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => {
              setFormErr("");
              setDetail(null);
              setOpen("new");
            }}
          >
            New contact
          </button>
        </div>
      </div>
      <p className="note">
        People and companies the office deals with. Each address is listed once. Nothing is sent from here: there are no
        mailing lists or campaigns.
      </p>
      {showImports && (
        <section className="card" aria-label="Import contacts">
          <b>Import</b>
          <p className="note">
            From a CSV file with a heading line (Name, Email, Phone, Company, Tags, Notes; exports from Google and
            Outlook work), or from the people who wrote to a connected mailbox. An admin approves an import before
            anyone is added.
          </p>
          <div className="row">
            <label className="btn g" htmlFor="contacts-file" style={{ margin: 0, color: "inherit" }}>
              Choose a CSV file
            </label>
            <input
              id="contacts-file"
              ref={file}
              type="file"
              accept=".csv,text/csv"
              className="sr-only"
              onChange={(e) => pickFile(e.target.files?.[0])}
            />
            {imports && imports.mailboxes.length > 0 && (
              <>
                <label className="sr-only" htmlFor="contacts-box">
                  Mailbox
                </label>
                <select
                  id="contacts-box"
                  style={{ width: "auto" }}
                  value={box || imports.mailboxes[0]!.id}
                  onChange={(e) => setBox(e.target.value)}
                >
                  {imports.mailboxes.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="btn g"
                  onClick={() =>
                    prepared(() =>
                      api("/api/contacts/imports", {
                        method: "POST",
                        json: { source: "mailbox", connectorId: box || imports.mailboxes[0]!.id },
                      }),
                    )
                  }
                >
                  Read this mailbox's senders
                </button>
              </>
            )}
          </div>
          {importMsg && <p className="note">{importMsg}</p>}
          {importErr && <p className="err">{importErr}</p>}
          {imports?.imports.map((imp) => (
            <ImportCard
              key={imp.id}
              imp={imp}
              canApprove={imports.canApprove}
              onDecide={async (decision, skip) => {
                await api(`/api/contacts/imports/${imp.id}`, { method: "POST", json: { decision, skip } });
                await loadImports();
                await load();
              }}
            />
          ))}
        </section>
      )}
      {open === "new" && (
        <ContactForm contact={null} busy={busy} error={formErr} onSave={save} onClose={() => setOpen(null)} />
      )}
      {open && open !== "new" && !detail && <p className="note">{formErr || "Loading…"}</p>}
      {open && open !== "new" && detail && (
        <>
          <ContactForm
            key={open}
            contact={detail.contact}
            busy={busy}
            error={formErr}
            onSave={save}
            onClose={() => setOpen(null)}
            onDelete={() => act(() => api(`/api/contacts/${open}`, { method: "DELETE" }))}
          />
          <Timeline
            items={detail.timeline}
            hasEmail={!!detail.contact.email}
            mail={mail}
            mailBusy={mailBusy}
            onLoadMail={loadMail}
          />
        </>
      )}
      <div className="lib-filters">
        <label className="sr-only" htmlFor="contacts-q">
          Search contacts
        </label>
        <input
          id="contacts-q"
          type="search"
          placeholder="Search by name, address, company or tag"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        <label className="sr-only" htmlFor="contacts-tag">
          Tag
        </label>
        <select id="contacts-tag" style={{ width: "auto" }} value={tag} onChange={(e) => setTag(e.target.value)}>
          <option value="">Every tag</option>
          {[...new Set([...d.tags, ...(tag ? [tag] : [])])].map((t) => (
            <option key={t} value={t}>
              {t}
            </option>
          ))}
        </select>
      </div>
      {err && <p className="err">{err}</p>}
      <div className="tablewrap" style={{ overflowX: "auto" }}>
        <table>
          <thead>
            <tr>
              <th>Name</th>
              <th>Email</th>
              <th>Phone</th>
              <th>Company</th>
              <th>Tags</th>
            </tr>
          </thead>
          <tbody>
            {d.contacts.length === 0 && (
              <tr>
                <td colSpan={5} className="note">
                  {q || tag ? "Nobody matches." : "No contacts yet. Add one, or import a CSV file."}
                </td>
              </tr>
            )}
            {d.contacts.map((c) => (
              <tr key={c.id} data-contact={c.id}>
                <td>
                  <button type="button" className="task-open" onClick={() => openContact(c.id)}>
                    {c.name}
                  </button>
                  {c.kind === "company" && <span className="note"> (company)</span>}
                </td>
                <td>{c.email ?? "—"}</td>
                <td>{c.phone ?? "—"}</td>
                <td>{c.company ?? "—"}</td>
                <td>
                  {c.tags.map((t) => (
                    <button key={t} type="button" className="pill contact-tag" onClick={() => setTag(t)}>
                      {t}
                    </button>
                  ))}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="note">{plural(d.contacts.length, "contact")}.</p>
    </>
  );
}
