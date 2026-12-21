"use client";
import Link from "next/link";
import { useEffect, useState } from "react";
import { api, fmtDate } from "@/lib/client";

type ItemType = "task" | "contact" | "document" | "doc" | "page" | "chat";
type Result = {
  bots: { id: string; name: string; snippet: string; href: string }[];
  messages: { id: string; room: string; author: string; snippet: string; href: string; at: string }[];
  items: { type: ItemType; id: string; title: string; detail: string; href: string }[];
};

/** The groups named things are shown in, in this order. */
const GROUPS: [ItemType, string][] = [
  ["task", "Task cards"],
  ["contact", "Contacts"],
  ["doc", "Docs"],
  ["document", "Uploaded documents"],
  ["page", "Pages"],
  ["chat", "Your chats"],
];

/** The server marks matched words with ⟦ ⟧; they are shown bold, and everything else as plain text. */
function Snippet({ text }: { text: string }) {
  const parts = text.split(/⟦(.*?)⟧/g);
  return (
    <span className="search-hit">
      {parts.map((p, i) =>
        // biome-ignore lint/suspicious/noArrayIndexKey: fixed list of text pieces
        i % 2 ? <b key={i}>{p}</b> : <span key={i}>{p}</span>,
      )}
    </span>
  );
}

/** Search across bots, messages, task cards, contacts, docs, documents, pages and chats: only what this person can open. */
export default function Search() {
  const [q, setQ] = useState("");
  const [res, setRes] = useState<Result | null>(null);
  const [err, setErr] = useState("");
  useEffect(() => {
    const term = q.trim();
    if (term.length < 2) {
      setRes(null);
      return;
    }
    const t = setTimeout(() => {
      api(`/api/search?q=${encodeURIComponent(term)}`)
        .then((r) => {
          setRes(r);
          setErr("");
        })
        .catch((e) => setErr((e as Error).message));
    }, 250);
    return () => clearTimeout(t);
  }, [q]);
  return (
    <>
      <h1>Search</h1>
      <label htmlFor="search-q" className="sr-only">
        Search
      </label>
      <input
        id="search-q"
        type="search"
        placeholder="Search bots, messages, tasks, contacts, docs…"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        style={{ width: "100%" }}
      />
      <p className="note">
        Bots you can use, messages in the rooms and conversations you can open, and the names of task cards, contacts,
        docs, uploaded documents, pages and your chats in this space.
      </p>
      {err && <p className="err">{err}</p>}
      {res && !res.bots.length && !res.messages.length && !res.items?.length && <p className="card">Nothing found.</p>}
      {GROUPS.map(([type, label]) => {
        const hits = res?.items?.filter((i) => i.type === type) ?? [];
        if (!hits.length) return null;
        return (
          <section key={type}>
            <h2>{label}</h2>
            {hits.map((i) => (
              <Link key={i.id} href={i.href} className="card" style={{ display: "block", color: "inherit" }}>
                <b>{i.title}</b>
                {i.detail && (
                  <>
                    <br />
                    <span className="note">{i.detail}</span>
                  </>
                )}
              </Link>
            ))}
          </section>
        );
      })}
      {res && res.bots.length > 0 && <h2>Bots</h2>}
      {res?.bots.map((b) => (
        <Link key={b.id} href={b.href} className="card" style={{ display: "block", color: "inherit" }}>
          <b>{b.name}</b>
          <br />
          <span className="note">{b.snippet}</span>
        </Link>
      ))}
      {res && res.messages.length > 0 && <h2>Messages</h2>}
      {res?.messages.map((m) => (
        <Link key={m.id} href={m.href} className="card" style={{ display: "block", color: "inherit" }}>
          <span className="note">
            {m.room} · {m.author} · {fmtDate(m.at)}
          </span>
          <br />
          <Snippet text={m.snippet} />
        </Link>
      ))}
    </>
  );
}
