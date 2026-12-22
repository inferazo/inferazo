"use client";
import {
  Bot,
  Code,
  Database,
  Image,
  LayoutGrid,
  Library,
  MessageSquare,
  Mic,
  Monitor,
  PanelLeft,
  Plus,
  Search,
  Settings,
  Sparkles,
  Stethoscope,
} from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { OPEN_PALETTE, OPEN_SETTINGS } from "@/lib/ask-events";
import { authClient } from "@/lib/auth-client";
import { api } from "@/lib/client";
import { askConfirm } from "@/lib/in-page-dialog";
import { isBuilt, PAGES } from "@/lib/pages";
import { BotAvatarIcon } from "./ask/bots/bot/avatar";
import { BOTS_CHANGED, type ListBot, NewBotDialog, useDms } from "./ask/bots/bot/bot-list";
import { ChatList, type ChatListRow } from "./ask/chat-list";
import { CommandPalette } from "./ask/command-palette";
import { SettingsModal } from "./ask/settings-modal";
import { type SpaceItem, SpaceSwitcher } from "./space-switcher";

/** Sent by the Chat page when its chats change (a new chat, a rename) so the sidebar's list follows. */
export const CHATS_CHANGED = "inferazo:chats-changed";
export function announceChats(activeId?: string | null): void {
  window.dispatchEvent(new CustomEvent(CHATS_CHANGED, { detail: { activeId: activeId ?? null } }));
}

/** Ask's own areas, behind the launcher (the grid icon) and listed in the expanded sidebar. */
const AREAS = [
  { href: "/ask/scribe", label: "Scribe", Icon: Stethoscope },
  { href: "/ask/voice", label: "Voice", Icon: Mic },
  { href: "/ask/images", label: "Images", Icon: Image },
  { href: "/ask/create", label: "Create", Icon: Sparkles },
  { href: "/ask/library", label: "Library", Icon: Library },
  { href: "/ask/data", label: "Data", Icon: Database },
  { href: "/ask/code", label: "Code", Icon: Code },
  { href: "/computers", label: "Computers", Icon: Monitor },
] as const;
const BOT_AREAS = [
  { href: "/ask/bots/room/general", label: "Chat room" },
  { href: "/ask/bots/manage", label: "All bots" },
  { href: "/ask/bots/routines", label: "Routines and triggers" },
  { href: "/ask/bots/skills", label: "Skills" },
  { href: "/ask/bots/approvals", label: "Approvals" },
  { href: "/ask/bots/email", label: "Bot email" },
  { href: "/ask/bots/chat", label: "Chat apps" },
] as const;

type Group = "Today" | "Yesterday" | "Earlier";
function groupOf(v: string | null | undefined, now = new Date()): Group {
  if (!v) return "Earlier";
  const d = new Date(v);
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day(now) - day(d)) / 86_400_000);
  return diff <= 0 ? "Today" : diff === 1 ? "Yesterday" : "Earlier";
}

/** Today / Yesterday / Earlier, newest first within each, empty groups left out. */
export function groupChats<T extends { updatedAt?: string | null }>(rows: T[], now = new Date()) {
  const out: { group: Group; rows: T[] }[] = [];
  for (const g of ["Today", "Yesterday", "Earlier"] as Group[]) {
    const r = rows.filter((x) => groupOf(x.updatedAt, now) === g);
    if (r.length) out.push({ group: g, rows: r });
  }
  return out;
}

/** A popover anchored to a rail button; closes on Escape or a click outside, and returns focus to its button. */
function usePopover() {
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    box.current?.querySelector<HTMLElement>("a, button")?.focus();
    const down = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!box.current?.contains(t) && !btn.current?.contains(t)) setOpen(false);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        btn.current?.focus();
      }
    };
    document.addEventListener("mousedown", down);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("mousedown", down);
      document.removeEventListener("keydown", key);
    };
  }, [open]);
  return { open, setOpen, btn, box };
}

export { OPEN_PALETTE, OPEN_SETTINGS, openSettings } from "@/lib/ask-events";

/** At 512px and under the rail is always compact (Grok Bot forces it at its minimum window). */
function useForcedCompact(px = 560) {
  const [on, setOn] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia(`(max-width: ${px}px)`);
    const f = () => setOn(mq.matches);
    f();
    mq.addEventListener("change", f);
    return () => mq.removeEventListener("change", f);
  }, [px]);
  return on;
}

/**
 * Ask's sidebar, Grok Bot style (measured against the reference, 18 Dec 2026). Compact it is an 88px rail on #0e0e0e:
 * the main tile (Chat, with our logo), a thin divider and one 54px tile per bot (radius 12, the open one on #202020);
 * at the bottom the sidebar toggle, New Bot, the "Apps and tools" launcher (every other area: Scribe, Voice, Images,
 * Create, Library, Data, Code, Computers, the bots' rooms, routines, skills, approvals, mail and chat apps, and the
 * rest of the workspace) and the person's menu. Expanded (280px): a top row with the toggle, Search (⌘K) and New Bot,
 * the main tile large, one 256x54 row per bot (picture, name, last message) and the person's chats grouped by day.
 * It replaces the app sidebar and any tab bar on every /ask page; it hosts the settings modal and the command palette.
 */
export function AskRail(p: {
  admin: boolean;
  tenantName: string;
  email: string;
  role: string;
  mode: string;
  spaces?: { current: string; mine: SpaceItem[] } | null;
}) {
  const path = usePathname();
  const router = useRouter();
  const [wideChoice, setWide] = useState(false);
  const forced = useForcedCompact();
  const [bots, setBots] = useState<ListBot[]>([]);
  const [chats, setChats] = useState<ChatListRow[]>([]);
  const [activeChat, setActiveChat] = useState<string | null>(null);
  const [waiting, setWaiting] = useState(0);
  const [creating, setCreating] = useState(false);
  const [canCreate, setCanCreate] = useState(false);
  const [settings, setSettings] = useState<{ section?: string; botId?: string } | null>(null);
  const [palette, setPalette] = useState(false);
  const dms = useDms();
  const launcher = usePopover();
  const me = usePopover();
  const wide = wideChoice && !forced;

  useEffect(() => {
    try {
      const saved = localStorage.getItem("iz.ask.rail");
      setWide(saved ? saved === "wide" : window.innerWidth >= 1280);
    } catch {}
  }, []);
  const toggle = useCallback(() => {
    setWide((was) => {
      const next = !was;
      try {
        localStorage.setItem("iz.ask.rail", next ? "wide" : "compact");
      } catch {}
      return next;
    });
  }, []);

  const loadChats = useCallback(() => {
    api<{ chats: ChatListRow[] }>("/api/chats")
      .then((r) => setChats((r.chats ?? []).filter((c) => c.mode !== "code")))
      .catch(() => {});
  }, []);
  const loadBots = useCallback(() => {
    // Other people's private bots are on All bots for admins, not in their sidebar.
    api<{ bots: (ListBot & { othersPrivate?: boolean })[]; canCreate?: boolean }>("/api/bots")
      .then((r) => {
        setBots((r.bots ?? []).filter((b) => !b.othersPrivate));
        setCanCreate(!!r.canCreate);
      })
      .catch(() => {});
  }, []);
  // each navigation (path) refreshes the lists
  useEffect(() => {
    loadBots();
    api<{ approvals: unknown[] }>("/api/bots/approvals")
      .then((r) => setWaiting(r.approvals.length))
      .catch(() => setWaiting(0));
    loadChats();
    setActiveChat(path === "/ask" ? new URLSearchParams(window.location.search).get("chat") : null);
  }, [path, loadChats, loadBots]);
  useEffect(() => {
    const on = (e: Event) => {
      const id = (e as CustomEvent<{ activeId: string | null }>).detail?.activeId;
      if (id !== undefined) setActiveChat(id);
      loadChats();
    };
    const onSettings = (e: Event) => setSettings((e as CustomEvent<{ section?: string; botId?: string }>).detail ?? {});
    const onPalette = () => setPalette(true);
    window.addEventListener(CHATS_CHANGED, on);
    window.addEventListener(BOTS_CHANGED, loadBots);
    window.addEventListener(OPEN_SETTINGS, onSettings);
    window.addEventListener(OPEN_PALETTE, onPalette);
    return () => {
      window.removeEventListener(CHATS_CHANGED, on);
      window.removeEventListener(BOTS_CHANGED, loadBots);
      window.removeEventListener(OPEN_SETTINGS, onSettings);
      window.removeEventListener(OPEN_PALETTE, onPalette);
    };
  }, [loadChats, loadBots]);

  const activeBot = path.startsWith("/ask/bots/dm/") ? path.split("/")[4] : null;
  // Keyboard, as in Grok Bot: ⌘K search, ⌘N New Bot, ⌘B compact sidebar, ⌘1-9 a bot, ⌥↑/⌥↓ the previous/next bot.
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (document.querySelector(".gm-dialog, [role='alertdialog']")) return;
      if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPalette(true);
      } else if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "b") {
        e.preventDefault();
        toggle();
      } else if (mod && e.altKey && e.key.toLowerCase() === "n" && canCreate) {
        e.preventDefault();
        setCreating(true);
      } else if (mod && !e.shiftKey && !e.altKey && /^[1-9]$/.test(e.key)) {
        const b = bots[Number(e.key) - 1];
        if (b) {
          e.preventDefault();
          router.push(`/ask/bots/dm/${b.id}`);
        }
      } else if (e.altKey && !mod && (e.key === "ArrowDown" || e.key === "ArrowUp") && bots.length) {
        const i = bots.findIndex((b) => b.id === activeBot);
        const n = e.key === "ArrowDown" ? (i + 1) % bots.length : (i - 1 + bots.length) % bots.length;
        e.preventDefault();
        router.push(`/ask/bots/dm/${bots[n]!.id}`);
      }
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [bots, activeBot, router, toggle, canCreate]);

  const onChat = path === "/ask";

  async function rename(id: string, title: string) {
    await api(`/api/chats/${id}`, { method: "PATCH", json: { title } });
    loadChats();
  }
  async function remove(c: ChatListRow) {
    const ok = await askConfirm({
      title: "Delete this chat?",
      message: `"${c.title}" and its questions and answers are removed for good.`,
      confirmLabel: "Delete",
      danger: true,
    });
    if (!ok) return;
    await api(`/api/chats/${c.id}`, { method: "DELETE" });
    loadChats();
    if (c.id === activeChat) router.push(`/ask?new=${Date.now()}`);
  }

  const workspace = PAGES.filter((pg) => pg.group && pg.key !== "ask" && (!pg.adminOnly || p.admin) && isBuilt(pg));
  const initials = p.email.slice(0, 2).toUpperCase();
  const preview = (b: ListBot) => {
    const dm = dms.find((d) => d.botId === b.id);
    return dm?.last ? `${dm.last.fromBot ? "" : "You: "}${dm.last.text.replace(/\s+/g, " ")}` : "Start a conversation";
  };

  const launcherMenu = launcher.open && (
    <div ref={launcher.box} className="ar-pop ar-launcher" role="menu" aria-label="Apps and tools">
      <div className="ar-pop-grid">
        {AREAS.map(({ href, label, Icon }) => (
          <Link key={href} href={href} role="menuitem" onClick={() => launcher.setOpen(false)}>
            <Icon size={18} aria-hidden="true" />
            <span>{label}</span>
          </Link>
        ))}
      </div>
      <p className="ar-sub">
        <Bot size={13} aria-hidden="true" /> Bots
      </p>
      {BOT_AREAS.map((a) => (
        <Link key={a.href} href={a.href} role="menuitem" onClick={() => launcher.setOpen(false)}>
          {a.label}
          {a.label === "Approvals" && waiting > 0 && <span className="ar-badge inline">{waiting}</span>}
        </Link>
      ))}
      <Link href="/connectors" role="menuitem" onClick={() => launcher.setOpen(false)}>
        Connect apps
      </Link>
      <p className="ar-sub">Workspace</p>
      {workspace.map((pg) => (
        <Link key={pg.key} href={pg.href} role="menuitem" onClick={() => launcher.setOpen(false)}>
          {pg.title}
        </Link>
      ))}
    </div>
  );

  return (
    <>
      <nav className={`arail ${wide ? "wide" : ""}`} aria-label="Ask">
        {wide && (
          <div className="ar-top">
            <button
              type="button"
              className="ar-ic"
              aria-label="Compact sidebar"
              title="Compact sidebar (⌘B)"
              onClick={toggle}
            >
              <PanelLeft size={18} aria-hidden="true" />
            </button>
            <span className="ar-top-r">
              <button
                type="button"
                className="ar-round"
                aria-label="Search"
                title="Search bots, chats and settings (⌘K)"
                onClick={() => setPalette(true)}
              >
                <Search size={18} aria-hidden="true" />
              </button>
              {canCreate && (
                <button
                  type="button"
                  className="ar-round"
                  aria-label="New Bot"
                  title="New Bot"
                  onClick={() => setCreating(true)}
                >
                  <Plus size={18} aria-hidden="true" />
                </button>
              )}
            </span>
          </div>
        )}
        <div className="ar-scroll">
          <ul className="ar-tiles">
            <li className="ar-main">
              <Link
                href={`/ask?new=${onChat ? Date.now() : ""}`}
                className={`ar-tile ${onChat ? "on" : ""}`}
                aria-current={onChat ? "page" : undefined}
                title="Chat"
                aria-label="Chat"
              >
                <span className="ar-glyph">
                  <s className="ar-logo-mark" aria-hidden="true" />
                  <MessageSquare size={11} aria-hidden="true" className="ar-main-badge" />
                </span>
                {wide && <span className="ar-name">Chat</span>}
              </Link>
            </li>
            {!wide && <li className="ar-div" aria-hidden="true" />}
            {bots.map((b) => {
              const dm = dms.find((d) => d.botId === b.id);
              return (
                <li key={b.id}>
                  <Link
                    href={`/ask/bots/dm/${b.id}`}
                    className={`ar-tile ${activeBot === b.id ? "on" : ""} ${b.enabled ? "" : "off"}`}
                    aria-current={activeBot === b.id ? "page" : undefined}
                    title={b.name}
                    aria-label={b.name}
                  >
                    <span className="ar-glyph">
                      <BotAvatarIcon bot={b} size={wide ? 36 : 40} />
                      {dm?.unread && <span className="ar-dot" role="img" aria-label="New message" />}
                    </span>
                    {wide && (
                      <span className="ar-text">
                        <span className="ar-name">{b.name}</span>
                        <span className="ar-prev">{preview(b)}</span>
                      </span>
                    )}
                  </Link>
                </li>
              );
            })}
          </ul>
          {wide && chats.length > 0 && (
            <>
              <p className="ar-head">Chats</p>
              {groupChats(chats).map((g) => (
                <div key={g.group} className="ar-group">
                  <p className="ar-sub">{g.group}</p>
                  <ChatList
                    bare
                    kind="chat"
                    chats={g.rows}
                    activeId={onChat ? activeChat : null}
                    onOpen={(id) => router.push(`/ask?chat=${id}`)}
                    onNew={() => router.push(`/ask?new=${Date.now()}`)}
                    onRename={rename}
                    onDelete={remove}
                    drawerOpen={false}
                    onDrawer={() => {}}
                  />
                </div>
              ))}
            </>
          )}
        </div>
        <div className="ar-bottom">
          {!wide && (
            <>
              {!forced && (
                <button
                  type="button"
                  className="ar-ic"
                  aria-label="Expand sidebar"
                  title="Expand sidebar (⌘B)"
                  onClick={toggle}
                >
                  <PanelLeft size={18} aria-hidden="true" />
                </button>
              )}
              {canCreate && (
                <button
                  type="button"
                  className="ar-ic"
                  aria-label="New Bot"
                  title="New Bot"
                  onClick={() => setCreating(true)}
                >
                  <Plus size={18} aria-hidden="true" />
                </button>
              )}
            </>
          )}
          <div className="ar-pop-wrap ar-launch">
            <button
              ref={launcher.btn}
              type="button"
              className={wide ? "ar-round" : "ar-ic"}
              aria-label="Apps and tools"
              title="Apps and tools"
              aria-haspopup="true"
              aria-expanded={launcher.open}
              onClick={() => launcher.setOpen(!launcher.open)}
            >
              <LayoutGrid size={18} aria-hidden="true" />
              {waiting > 0 && <span className="ar-badge">{waiting}</span>}
            </button>
            {launcherMenu}
          </div>
          <div className="ar-pop-wrap ar-mewrap">
            <button
              ref={me.btn}
              type="button"
              className="ar-me"
              aria-label={`Your account: ${p.email}`}
              title={p.email}
              aria-haspopup="true"
              aria-expanded={me.open}
              onClick={() => me.setOpen(!me.open)}
            >
              <span className="ar-avatar">
                {initials}
                <span className="ar-online" aria-hidden="true" />
              </span>
              {wide && <span className="ar-email">{p.email}</span>}
            </button>
            {me.open && (
              <div ref={me.box} className="ar-pop ar-menu" role="menu" aria-label="Your account">
                <p className="ar-sub">
                  {p.tenantName} · {p.role} · {p.mode === "saas" ? "app.inferazo.com" : "This server"}
                </p>
                <SpaceSwitcher initial={p.spaces} />
                <Link href="/status" role="menuitem" onClick={() => me.setOpen(false)}>
                  Status
                </Link>
                <Link href="/profile" role="menuitem" onClick={() => me.setOpen(false)}>
                  Profile and memory
                </Link>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    me.setOpen(false);
                    setSettings({});
                  }}
                >
                  <Settings size={14} aria-hidden="true" /> Settings
                </button>
                <Link href="/settings" role="menuitem" onClick={() => me.setOpen(false)}>
                  Workspace settings
                </Link>
                <Link href="/help" role="menuitem" onClick={() => me.setOpen(false)}>
                  Help
                </Link>
                <button
                  type="button"
                  role="menuitem"
                  onClick={async () => {
                    await authClient.signOut();
                    router.push("/sign-in");
                  }}
                >
                  Sign out
                </button>
              </div>
            )}
          </div>
        </div>
      </nav>
      {creating && <NewBotDialog onClose={() => setCreating(false)} />}
      {settings && (
        <SettingsModal
          admin={p.admin}
          email={p.email}
          tenantName={p.tenantName}
          role={p.role}
          mode={p.mode}
          section={settings.section}
          botId={settings.botId ?? activeBot ?? undefined}
          bots={bots}
          onClose={() => setSettings(null)}
        />
      )}
      {palette && (
        <CommandPalette
          bots={bots}
          chats={chats}
          activeBot={activeBot ?? null}
          admin={p.admin}
          onClose={() => setPalette(false)}
          onNewBot={canCreate ? () => setCreating(true) : undefined}
          onSettings={(section) => setSettings({ section })}
          onToggleRail={toggle}
        />
      )}
    </>
  );
}
