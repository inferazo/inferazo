"use client";
import { Check, Keyboard, LayoutGrid, MessageSquare, PanelLeft, Plus, Search, Settings } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "@/lib/client";
import { Modal } from "@/lib/modal";
import { PREFS_EVENT } from "../prefs-applier";
import { BotAvatarIcon } from "./bots/bot/avatar";
import type { ListBot } from "./bots/bot/bot-list";
import type { ChatListRow } from "./chat-list";
import { SECTIONS } from "./settings-modal";

interface Item {
  id: string;
  group: "Bots" | "Chats" | "Actions" | "Settings";
  label: string;
  sub?: string;
  icon: React.ReactNode;
  keywords?: string;
  run: () => void;
  checked?: boolean;
}

/** Ask's keyboard shortcuts (the palette's "Keyboard shortcuts" and the ? in the palette open this list). */
export const SHORTCUTS: [string, string][] = [
  ["⌘ K", "Search bots, chats and settings"],
  ["⌘ ⌥ N", "New Bot"],
  ["⌘ 1–9", "Go to a bot"],
  ["⌥ ↑ / ⌥ ↓", "Previous / next bot"],
  ["⌘ B", "Compact or expand the sidebar"],
  ["⌘ ⇧ I", "Bot details panel"],
  ["Alt R", "Reply to the selected words"],
  ["Enter", "Send (or ⌘ Enter, in Settings › General)"],
  ["Esc", "Close a dialog or panel"],
];

/**
 * The command palette (⌘K, or Search in the sidebar), Grok Bot style (screenshots 16-17): a 611x713 modal with a
 * search box, then Bots, Chats, Actions and Settings groups. Arrows move, Enter opens, Esc closes. Settings rows open
 * the settings modal on that section; the Theme rows set the theme at once.
 */
export function CommandPalette(p: {
  bots: ListBot[];
  chats: ChatListRow[];
  activeBot: string | null;
  admin: boolean;
  onClose: () => void;
  /** Absent when this person may not make bots (Admins only). */
  onNewBot?: () => void;
  onSettings: (section: string) => void;
  onToggleRail: () => void;
}) {
  const router = useRouter();
  const [q, setQ] = useState("");
  const [hi, setHi] = useState(0);
  const [keys, setKeys] = useState(false);
  const [theme, setTheme] = useState<string>(() =>
    typeof document === "undefined" ? "dark" : (document.documentElement.dataset.theme ?? "dark"),
  );
  const list = useRef<HTMLUListElement>(null);

  const go = (fn: () => void) => () => {
    p.onClose();
    fn();
  };
  const setThemeTo = (t: string) => async () => {
    setTheme(t);
    window.dispatchEvent(new CustomEvent(PREFS_EVENT, { detail: { theme: t } }));
    await api("/api/me/prefs", { method: "PATCH", json: { theme: t } }).catch(() => {});
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: rebuilt when the lists or the theme change
  const all: Item[] = useMemo(() => {
    const out: Item[] = [];
    for (const b of p.bots)
      out.push({
        id: `bot-${b.id}`,
        group: "Bots",
        label: b.name,
        icon: <BotAvatarIcon bot={b} size={32} />,
        run: go(() => router.push(`/ask/bots/dm/${b.id}`)),
      });
    for (const c of p.chats.slice(0, 40))
      out.push({
        id: `chat-${c.id}`,
        group: "Chats",
        label: c.title,
        icon: <MessageSquare size={18} aria-hidden="true" />,
        run: go(() => router.push(`/ask?chat=${c.id}`)),
      });
    if (p.onNewBot)
      out.push({
        id: "new-bot",
        group: "Actions",
        label: "New Bot",
        icon: <Plus size={18} aria-hidden="true" />,
        run: go(p.onNewBot),
      });
    out.push(
      {
        id: "new-chat",
        group: "Actions",
        label: "New chat",
        icon: <MessageSquare size={18} aria-hidden="true" />,
        run: go(() => router.push(`/ask?new=${Date.now()}`)),
      },
      {
        id: "room",
        group: "Actions",
        label: "Chat room",
        sub: "Talk with people and bots together",
        icon: <MessageSquare size={18} aria-hidden="true" />,
        run: go(() => router.push("/ask/bots/room/general")),
      },
      {
        id: "keys",
        group: "Actions",
        label: "Keyboard shortcuts",
        sub: "Help",
        icon: <Keyboard size={18} aria-hidden="true" />,
        run: () => setKeys(true),
      },
      {
        id: "apps",
        group: "Actions",
        label: "Connect apps",
        sub: "Mail, calendars, files and other apps",
        icon: <LayoutGrid size={18} aria-hidden="true" />,
        run: go(() => router.push("/connectors")),
      },
      {
        id: "rail",
        group: "Actions",
        label: "Compact or expand the sidebar",
        icon: <PanelLeft size={18} aria-hidden="true" />,
        run: go(p.onToggleRail),
      },
    );
    for (const s of SECTIONS.filter((s) => s.id !== "workspace" || p.admin))
      out.push({
        id: `set-${s.id}`,
        group: "Settings",
        label: `Settings › ${s.label}`,
        icon: <s.Icon size={18} aria-hidden="true" />,
        run: go(() => p.onSettings(s.id)),
      });
    for (const [t, l] of [
      ["system", "System"],
      ["light", "Light"],
      ["dark", "Dark"],
    ] as const)
      out.push({
        id: `theme-${t}`,
        group: "Settings",
        label: `Appearance › Theme › ${l}`,
        keywords: "theme appearance dark light",
        icon: <Settings size={18} aria-hidden="true" />,
        checked: theme === t,
        run: setThemeTo(t),
      });
    return out;
  }, [p.bots, p.chats, p.admin, theme]);

  const needle = q.trim().toLowerCase();
  const shown = needle
    ? all.filter((i) => `${i.label} ${i.sub ?? ""} ${i.keywords ?? ""}`.toLowerCase().includes(needle))
    : all.filter((i) => i.group !== "Chats");
  if (needle)
    shown.push({
      id: "search-all",
      group: "Actions",
      label: `Search everything for "${q.trim()}"`,
      sub: "Documents, messages, mail and more",
      icon: <Search size={18} aria-hidden="true" />,
      run: go(() => router.push(`/search?q=${encodeURIComponent(q.trim())}`)),
    });
  const groups = (["Bots", "Chats", "Actions", "Settings"] as const)
    .map((g) => ({ g, items: shown.filter((i) => i.group === g) }))
    .filter((x) => x.items.length);
  const flat = groups.flatMap((x) => x.items);
  const cur = Math.min(hi, Math.max(0, flat.length - 1));

  // biome-ignore lint/correctness/useExhaustiveDependencies: back to the top when the search changes
  useEffect(() => {
    setHi(0);
  }, [needle]);
  useEffect(() => {
    list.current?.querySelector(`[data-i="${cur}"]`)?.scrollIntoView?.({ block: "nearest" });
  }, [cur]);

  if (keys)
    return (
      <Modal labelledBy="ks-title" className="gm-keys" onClose={p.onClose}>
        <div className="gm-head">
          <h2 id="ks-title">Keyboard shortcuts</h2>
        </div>
        <dl className="gm-keylist">
          {SHORTCUTS.map(([k, what]) => (
            <div key={k}>
              <dt>{what}</dt>
              <dd>
                {k.split(" ").map((c) => (
                  <kbd key={c}>{c}</kbd>
                ))}
              </dd>
            </div>
          ))}
        </dl>
      </Modal>
    );

  return (
    <Modal label="Search" className="gm-palette" onClose={p.onClose} initial="#pal-q">
      <div className="pal-search">
        <Search size={22} aria-hidden="true" />
        <input
          id="pal-q"
          type="search"
          aria-controls="pal-list"
          aria-describedby="pal-hint"
          aria-label="Search bots, chats and settings"
          placeholder="Search bots, chats, settings…"
          autoComplete="off"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setHi((cur + 1) % Math.max(1, flat.length));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setHi((cur - 1 + flat.length) % Math.max(1, flat.length));
            } else if (e.key === "Enter") {
              e.preventDefault();
              flat[cur]?.run();
            }
          }}
        />
      </div>
      <p id="pal-hint" className="sr-only">
        Arrow keys move through the results, Enter opens the highlighted one.
      </p>
      <ul className="pal-list" id="pal-list" aria-label="Results" ref={list}>
        {groups.map(({ g, items }) => (
          <li key={g}>
            <p className="pal-group" id={`palg-${g}`}>
              {g}
            </p>
            <ul aria-labelledby={`palg-${g}`}>
              {items.map((i) => {
                const n = flat.indexOf(i);
                return (
                  <li key={i.id}>
                    <button
                      type="button"
                      id={`pal-${i.id}`}
                      data-i={n}
                      aria-current={n === cur ? "true" : undefined}
                      aria-pressed={i.checked}
                      className={`pal-item ${n === cur ? "on" : ""}`}
                      onMouseMove={() => n !== cur && setHi(n)}
                      onFocus={() => setHi(n)}
                      onClick={() => i.run()}
                    >
                      <span className="pal-ic">{i.icon}</span>
                      <span className="pal-text">
                        <span>{i.label}</span>
                        {i.sub && <span className="pal-sub">{i.sub}</span>}
                      </span>
                      {i.checked && <Check size={16} aria-hidden="true" />}
                    </button>
                  </li>
                );
              })}
            </ul>
          </li>
        ))}
        {!flat.length && <li className="pal-empty">Nothing matches.</li>}
      </ul>
    </Modal>
  );
}
