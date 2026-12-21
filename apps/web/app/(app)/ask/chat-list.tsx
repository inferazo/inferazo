"use client";
import { useEffect, useRef, useState } from "react";

export interface ChatListRow {
  id: string;
  title: string;
  mode: string;
  updatedAt?: string | null;
}

const MODE_LABEL: Record<string, string> = { documents: "Docs", general: "General", documents_first: "Docs first" };

/** "Today 10:22", "Yesterday", "12 Dec": the muted second line under a chat's title. */
export function chatWhen(v: string | null | undefined, now = new Date()): string {
  if (!v) return "";
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return "";
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day(now) - day(d)) / 86_400_000);
  if (diff === 0) return `Today ${d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}`;
  if (diff === 1) return "Yesterday";
  return d.toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    ...(d.getFullYear() !== now.getFullYear() ? { year: "numeric" } : {}),
  });
}

export interface ChatListProps {
  kind: "chat" | "code";
  chats: ChatListRow[];
  activeId: string | null;
  onOpen: (id: string) => void;
  onNew: () => void;
  onRename: (id: string, title: string) => Promise<void> | void;
  onDelete: (c: ChatListRow) => void;
  /** Phones: the list is a sheet opened from the "Chats" button above the conversation. */
  drawerOpen: boolean;
  onDrawer: (open: boolean) => void;
  /** Only the rows (the Ask sidebar groups them by day and has its own New chat). */
  bare?: boolean;
}

/**
 * The person's own chats: one line per title (full title on hover), a muted date / mode line, and a "⋯" menu per row
 * with Rename and Delete that works without a mouse. Rename edits across the whole row (Enter saves, Escape cancels).
 * Fixed width on desktop; on phones it is a sheet (chat-panel.tsx opens it with the Chats button).
 */
export function ChatList(p: ChatListProps) {
  const code = p.kind === "code";
  const [menu, setMenu] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ id: string; title: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const triggers = useRef(new Map<string, HTMLButtonElement | null>());
  const menuRef = useRef<HTMLDivElement>(null);

  // Clicks outside an open menu close it.
  useEffect(() => {
    if (!menu) return;
    const close = (e: MouseEvent) => {
      const t = e.target as Node;
      if (menuRef.current?.contains(t) || triggers.current.get(menu)?.contains(t)) return;
      setMenu(null);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [menu]);

  // The first item gets focus when a menu opens, so arrow keys work straight away.
  useEffect(() => {
    if (menu) menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
  }, [menu]);

  // Escape closes the phone sheet.
  useEffect(() => {
    if (!p.drawerOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !menu && !editing) p.onDrawer(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [p.drawerOpen, p.onDrawer, menu, editing]);

  function closeMenu(id: string) {
    setMenu(null);
    triggers.current.get(id)?.focus();
  }

  function onMenuKey(e: React.KeyboardEvent, id: string) {
    const items = [...(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [])];
    const i = items.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const n = items.length;
      items[(i + (e.key === "ArrowDown" ? 1 : n - 1) + n) % n]?.focus();
    } else if (e.key === "Home") {
      e.preventDefault();
      items[0]?.focus();
    } else if (e.key === "End") {
      e.preventDefault();
      items.at(-1)?.focus();
    } else if (e.key === "Escape") {
      e.preventDefault();
      closeMenu(id);
    } else if (e.key === "Tab") setMenu(null);
  }

  function startRename(c: ChatListRow) {
    setMenu(null);
    setEditing({ id: c.id, title: c.title });
  }

  async function save(e?: React.FormEvent) {
    e?.preventDefault();
    if (!editing || saving) return;
    const title = editing.title.trim();
    if (!title) return;
    setSaving(true);
    try {
      await p.onRename(editing.id, title);
      const id = editing.id;
      setEditing(null);
      requestAnimationFrame(() => triggers.current.get(id)?.focus());
    } finally {
      setSaving(false);
    }
  }

  function cancel() {
    const id = editing?.id;
    setEditing(null);
    if (id) requestAnimationFrame(() => triggers.current.get(id)?.focus());
  }

  const rows = (
    <ul className="chatlist-items">
      {p.chats.map((c) => {
        const on = c.id === p.activeId;
        const sub = [chatWhen(c.updatedAt), !code && c.mode !== "documents" ? (MODE_LABEL[c.mode] ?? c.mode) : ""]
          .filter(Boolean)
          .join(" · ");
        if (editing?.id === c.id)
          return (
            <li key={c.id} className="ci-row editing">
              <form className="ci-edit" onSubmit={save}>
                <label className="sr-only" htmlFor={`rename-${c.id}`}>
                  New name for the chat
                </label>
                <input
                  id={`rename-${c.id}`}
                  name="title"
                  value={editing.title}
                  maxLength={80}
                  // biome-ignore lint/a11y/noAutofocus: the field the person just asked to edit
                  autoFocus
                  onFocus={(e) => e.currentTarget.select()}
                  onChange={(e) => setEditing({ id: c.id, title: e.target.value })}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      e.preventDefault();
                      e.stopPropagation();
                      cancel();
                    }
                  }}
                />
                <button
                  type="submit"
                  className="icon-btn"
                  aria-label="Save name"
                  title="Save (Enter)"
                  disabled={saving}
                >
                  ✓
                </button>
                <button type="button" className="icon-btn" aria-label="Cancel" title="Cancel (Esc)" onClick={cancel}>
                  ✕
                </button>
              </form>
            </li>
          );
        return (
          <li key={c.id} className={`ci-row ${on ? "on" : ""} ${menu === c.id ? "menu-open" : ""}`}>
            <button
              type="button"
              className="ci"
              title={c.title}
              aria-current={on ? "true" : undefined}
              onClick={() => p.onOpen(c.id)}
            >
              <span className="ci-title">{c.title}</span>
              {sub && <span className="ci-sub">{sub}</span>}
            </button>
            <button
              type="button"
              className="icon-btn ci-more"
              aria-label={`Actions for chat ${c.title}`}
              aria-haspopup="menu"
              aria-expanded={menu === c.id}
              aria-controls={menu === c.id ? `chatmenu-${c.id}` : undefined}
              title="Rename or delete"
              ref={(el) => {
                triggers.current.set(c.id, el);
              }}
              onClick={() => setMenu(menu === c.id ? null : c.id)}
              onKeyDown={(e) => {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setMenu(c.id);
                }
              }}
            >
              ⋯
            </button>
            {menu === c.id && (
              <div
                ref={menuRef}
                id={`chatmenu-${c.id}`}
                className="ci-menu"
                role="menu"
                aria-label={`Chat ${c.title}`}
                onKeyDown={(e) => onMenuKey(e, c.id)}
              >
                <button type="button" role="menuitem" onClick={() => startRename(c)}>
                  Rename
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="rd"
                  onClick={() => {
                    setMenu(null);
                    p.onDelete(c);
                  }}
                >
                  Delete
                </button>
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
  if (p.bare) return rows;
  return (
    <>
      {p.drawerOpen && (
        <button
          type="button"
          className="chatlist-backdrop"
          aria-label="Close chats"
          tabIndex={-1}
          onClick={() => p.onDrawer(false)}
        />
      )}
      <nav
        className={`chatlist ${p.drawerOpen ? "open" : ""}`}
        id={`chatlist-${p.kind}`}
        aria-label={code ? "Your code chats" : "Your chats"}
      >
        <div className="chatlist-top">
          <button type="button" className="btn" onClick={p.onNew}>
            + New {code ? "code chat" : "chat"}
          </button>
          <button
            type="button"
            className="icon-btn chatlist-close"
            aria-label="Close chats"
            onClick={() => p.onDrawer(false)}
          >
            ✕
          </button>
        </div>
        <p className="note chatlist-head">Your {code ? "code chats" : "chats"} · only you see them</p>
        {p.chats.length === 0 && <p className="note">No chats yet.</p>}
        {rows}
      </nav>
    </>
  );
}
