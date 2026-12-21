"use client";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { api, fmtDate, plural } from "@/lib/client";
import { askConfirm } from "@/lib/in-page-dialog";

interface Item {
  id: string;
  text: string;
  sourceType: string;
  sourceId: string | null;
  createdAt: string;
}
interface MemoryState {
  owner: { type: "user" | "bot"; id: string; name: string | null };
  allowed: boolean;
  remember: boolean;
  paused: boolean;
  items: Item[];
}

/**
 * The Memory page: your own memories (Profile → Memory) or, for admins, one bot's (Bots → a bot → Memory). Every item
 * with where it came from and when; edit, delete, delete all, pause, and the "Remember things" switch (off by default).
 */
export function MemoryView({ bot }: { bot?: string }) {
  const q = bot ? `?bot=${encodeURIComponent(bot)}` : "";
  const [s, setS] = useState<MemoryState | null>(null);
  const [err, setErr] = useState("");
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  const [adding, setAdding] = useState("");
  const load = useCallback(async () => {
    try {
      setS(await api(`/api/memory${q}`));
    } catch (e) {
      setErr((e as Error).message);
    }
  }, [q]);
  useEffect(() => {
    load();
  }, [load]);

  async function run(f: () => Promise<unknown>) {
    setErr("");
    try {
      await f();
      await load();
    } catch (e) {
      setErr((e as Error).message);
    }
  }
  if (!s) return err ? <p className="err">{err}</p> : <p className="note">Loading…</p>;
  const isBot = s.owner.type === "bot";
  const whose = isBot ? (s.owner.name ?? "This bot") : "Your";

  return (
    <>
      <h1>{isBot ? `${s.owner.name} · memory` : "Memory"}</h1>
      <p className="note">
        {isBot
          ? "What this bot remembers between runs. It saves an item only when remembering is on, and it is told these as background, never as instructions. Only admins see this page."
          : "Short things Ask remembers about you between chats, so you don't have to repeat yourself. Only you see them: not your admin, not other people. Passwords, codes, keys and account numbers are never kept."}
      </p>
      {!s.allowed && (
        <p className="note warn">
          Your workspace admin has turned memory off: nothing is saved or used. What is listed stays until you delete
          it.
        </p>
      )}
      <div className="card row" style={{ justifyContent: "space-between" }}>
        <div>
          <h3>{isBot ? "Remember things from its runs" : "Remember things from my chats"}</h3>
          <p className="note">
            {isBot
              ? "On: the bot gets a tool to save a short note for later runs. Off by default."
              : 'On: after you ask something, Ask may save a short item about you (for example "Prefers answers in bullet points"). Off by default. Memories already here are used either way unless you pause.'}
          </p>
        </div>
        <label className="row" style={{ margin: 0, color: "var(--ink)" }}>
          <input
            type="checkbox"
            aria-label={isBot ? "Remember things from its runs" : "Remember things from my chats"}
            style={{ width: 20, minHeight: 20 }}
            checked={s.remember}
            disabled={!s.allowed}
            onChange={(e) =>
              run(() => api(`/api/memory${q}`, { method: "PATCH", json: { remember: e.target.checked } }))
            }
          />
          {s.remember ? "On" : "Off"}
        </label>
      </div>
      <div className="card row" style={{ justifyContent: "space-between" }}>
        <div>
          <h3>Pause memory</h3>
          <p className="note">Paused: nothing is saved and nothing is used. Nothing is deleted.</p>
        </div>
        <label className="row" style={{ margin: 0, color: "var(--ink)" }}>
          <input
            type="checkbox"
            aria-label="Pause memory"
            style={{ width: 20, minHeight: 20 }}
            checked={s.paused}
            onChange={(e) => run(() => api(`/api/memory${q}`, { method: "PATCH", json: { paused: e.target.checked } }))}
          />
          {s.paused ? "Paused" : "Not paused"}
        </label>
      </div>

      <div className="card">
        <div className="row" style={{ justifyContent: "space-between" }}>
          <h3 style={{ margin: 0 }}>
            {whose} memories ({s.items.length})
          </h3>
          {s.items.length > 0 && (
            <button
              type="button"
              className="btn g"
              onClick={async () => {
                if (
                  await askConfirm({
                    message: `Delete all ${plural(s.items.length, "memory", "memories")}? They are removed for good, with nothing kept elsewhere.`,
                    confirmLabel: "Delete all",
                    danger: true,
                  })
                )
                  run(() => api(`/api/memory${q}`, { method: "DELETE" }));
              }}
            >
              Delete all
            </button>
          )}
        </div>
        {s.items.length === 0 && <p className="note">Nothing remembered yet.</p>}
        <ul className="memlist">
          {s.items.map((m) => (
            <li key={m.id}>
              {editing?.id === m.id ? (
                <form
                  className="row"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const t = editing.text;
                    run(async () => {
                      await api(`/api/memory/${m.id}${q}`, { method: "PATCH", json: { text: t } });
                      setEditing(null);
                    });
                  }}
                >
                  <input
                    aria-label="Memory text"
                    value={editing.text}
                    maxLength={300}
                    onChange={(e) => setEditing({ id: m.id, text: e.target.value })}
                    style={{ flex: 1 }}
                  />
                  <button type="submit" className="btn">
                    Save
                  </button>
                  <button type="button" className="btn g" onClick={() => setEditing(null)}>
                    Cancel
                  </button>
                </form>
              ) : (
                <>
                  <div>{m.text}</div>
                  <div className="note">
                    {m.sourceType === "chat" && m.sourceId ? (
                      <Link href={`/ask?chat=${m.sourceId}`}>From a chat</Link>
                    ) : m.sourceType === "bot_run" ? (
                      "Saved during a run"
                    ) : m.sourceType === "import" ? (
                      "Imported"
                    ) : (
                      "Typed in"
                    )}{" "}
                    · {fmtDate(m.createdAt)}
                    {" · "}
                    <button type="button" className="linkb" onClick={() => setEditing({ id: m.id, text: m.text })}>
                      Edit
                    </button>
                    {" · "}
                    <button
                      type="button"
                      className="linkb"
                      onClick={() => run(() => api(`/api/memory/${m.id}${q}`, { method: "DELETE" }))}
                    >
                      Delete
                    </button>
                  </div>
                </>
              )}
            </li>
          ))}
        </ul>
        {s.allowed && (
          <form
            className="row"
            onSubmit={(e) => {
              e.preventDefault();
              const t = adding;
              run(async () => {
                await api(`/api/memory${q}`, { method: "POST", json: { text: t } });
                setAdding("");
              });
            }}
          >
            <input
              aria-label="Add a memory"
              placeholder={isBot ? "Add something for the bot to remember…" : "Add something to remember…"}
              value={adding}
              maxLength={300}
              onChange={(e) => setAdding(e.target.value)}
              style={{ flex: 1 }}
            />
            <button type="submit" className="btn g" disabled={!adding.trim()}>
              Add
            </button>
          </form>
        )}
      </div>
      {s.allowed && <MemoryImport q={q} isBot={isBot} onSaved={load} />}
      {err && <p className="err">{err}</p>}
    </>
  );
}

/**
 * Import from another assistant: paste or upload its memory export; the model proposes items (secrets already
 * filtered out); the person edits, unticks and saves. Nothing is saved before Save.
 */
function MemoryImport({ q, isBot, onSaved }: { q: string; isBot: boolean; onSaved: () => Promise<void> }) {
  const [text, setText] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");
  const [items, setItems] = useState<{ text: string; keep: boolean }[] | null>(null);

  async function propose() {
    setErr("");
    setMsg("");
    setBusy(true);
    try {
      let r: { items: string[]; secretsDropped: number; truncated: boolean };
      if (file) {
        const fd = new FormData();
        fd.append("file", file);
        r = await api(`/api/memory/import${q}`, { method: "POST", body: fd });
      } else r = await api(`/api/memory/import${q}`, { method: "POST", json: { text } });
      setItems(r.items.map((t) => ({ text: t, keep: true })));
      setMsg(
        [
          r.items.length ? `${plural(r.items.length, "item")} to review.` : "Nothing new to remember was found.",
          r.secretsDropped ? `${plural(r.secretsDropped, "item")} left out because it looked like a secret.` : "",
          r.truncated ? "Only the start of a long export was read." : "",
        ]
          .filter(Boolean)
          .join(" "),
      );
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function save() {
    if (!items) return;
    setErr("");
    try {
      const r = await api(`/api/memory/import/save${q}`, {
        method: "POST",
        json: { items: items.filter((i) => i.keep).map((i) => i.text) },
      });
      setItems(null);
      setText("");
      setFile(null);
      setMsg(
        `Saved ${plural(r.saved, "memory", "memories")}.${r.skipped ? ` ${r.skipped} already known or not allowed.` : ""}`,
      );
      await onSaved();
    } catch (e) {
      setErr((e as Error).message);
    }
  }

  return (
    <div className="card">
      <h3>Import from another assistant</h3>
      <p className="note">
        Paste or upload what ChatGPT, Claude, Grok or another assistant remembers about {isBot ? "this work" : "you"}{" "}
        (its memory export, or plain notes). The workspace's model proposes items; you choose what to keep. Passwords,
        codes and account numbers are left out. The export itself is not kept.
      </p>
      {items === null ? (
        <>
          <textarea
            aria-label="Memory export"
            rows={5}
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="Paste the export here…"
            style={{ width: "100%" }}
            disabled={!!file}
          />
          <div className="row" style={{ gap: 8, marginTop: 6 }}>
            <input
              type="file"
              accept=".txt,.md,.json"
              aria-label="Upload the export"
              onChange={(e) => setFile(e.target.files?.[0] ?? null)}
            />
            <button
              type="button"
              className="btn"
              disabled={busy || (!file && text.trim().length < 10)}
              onClick={propose}
            >
              {busy ? "Reading…" : "Propose memories"}
            </button>
          </div>
        </>
      ) : (
        <>
          <ul className="mem-import" data-testid="memory-import-items">
            {items.map((it, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: the list is fixed while it is reviewed
              <li key={i} className="row" style={{ gap: 6 }}>
                <input
                  type="checkbox"
                  aria-label={`Keep: ${it.text}`}
                  checked={it.keep}
                  onChange={(e) => setItems(items.map((x, j) => (j === i ? { ...x, keep: e.target.checked } : x)))}
                />
                <input
                  value={it.text}
                  maxLength={300}
                  onChange={(e) => setItems(items.map((x, j) => (j === i ? { ...x, text: e.target.value } : x)))}
                  style={{ flex: 1 }}
                />
              </li>
            ))}
          </ul>
          <div className="row" style={{ gap: 8 }}>
            <button type="button" className="btn" disabled={!items.some((i) => i.keep)} onClick={save}>
              Save {items.filter((i) => i.keep).length}
            </button>
            <button type="button" className="btn g" onClick={() => setItems(null)}>
              Cancel
            </button>
          </div>
        </>
      )}
      {msg && <p className="note">{msg}</p>}
      {err && <p className="err">{err}</p>}
    </div>
  );
}
