"use client";
import { useCallback, useEffect, useState } from "react";
import { api, fmtDate } from "@/lib/client";
import { askConfirm } from "@/lib/in-page-dialog";

interface Note {
  id: string;
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
}

/** Profile → 2-step backup notes: your own backup codes, kept encrypted; only you can open them, never a bot. */
export function BackupNotes({ privacy }: { privacy: string }) {
  const [notes, setNotes] = useState<Note[] | null>(null);
  const [open, setOpen] = useState<{ id: string; notes: string } | null>(null);
  const [name, setName] = useState("");
  const [text, setText] = useState("");
  const [err, setErr] = useState("");
  const load = useCallback(async () => setNotes((await api<{ notes: Note[] }>("/api/vault/backup")).notes), []);
  useEffect(() => {
    load().catch((e) => setErr(e.message));
  }, [load]);

  async function add(e: React.FormEvent) {
    e.preventDefault();
    setErr("");
    try {
      await api("/api/vault/backup", { method: "POST", json: { name, notes: text } });
      setName("");
      setText("");
      await load();
    } catch (e) {
      setErr((e as Error).message);
    }
  }
  async function show(n: Note) {
    if (open?.id === n.id) return setOpen(null);
    try {
      setOpen(await api(`/api/vault/backup/${n.id}`));
    } catch (e) {
      setErr((e as Error).message);
    }
  }
  async function remove(n: Note) {
    if (!(await askConfirm({ message: `Delete "${n.name}"?`, confirmLabel: "Delete", danger: true }))) return;
    await api(`/api/vault/backup/${n.id}`, { method: "DELETE" });
    setOpen(null);
    await load();
  }

  return (
    <div className="card">
      <h3>2-step backup notes</h3>
      <p className="note">
        Backup codes or recovery notes for your own accounts. Only you can open them; admins and bots cannot. {privacy}
      </p>
      {err && <p className="err">{err}</p>}
      {notes?.map((n) => (
        <div key={n.id} style={{ marginBottom: 6 }}>
          <div className="row" style={{ gap: 8 }}>
            <b>{n.name}</b>
            <span className="note">{n.lastUsedAt ? `opened ${fmtDate(n.lastUsedAt)}` : "never opened"}</span>
            <button type="button" className="btn g" onClick={() => show(n)}>
              {open?.id === n.id ? "Hide" : "Show"}
            </button>
            <button type="button" className="btn g" onClick={() => remove(n)}>
              Delete
            </button>
          </div>
          {open?.id === n.id && <pre className="note">{open.notes}</pre>}
        </div>
      ))}
      <form onSubmit={add} className="row" style={{ gap: 8, flexWrap: "wrap", marginTop: 8 }}>
        <input placeholder="Account, e.g. Google" value={name} onChange={(e) => setName(e.target.value)} />
        <textarea
          placeholder="Backup codes or notes"
          value={text}
          onChange={(e) => setText(e.target.value)}
          rows={3}
          style={{ flex: 1, minWidth: 240 }}
        />
        <button type="submit" className="btn">
          Save
        </button>
      </form>
    </div>
  );
}
