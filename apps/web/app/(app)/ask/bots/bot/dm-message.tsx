"use client";
import { CornerUpRight, Ellipsis, Reply, SmilePlus } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { api } from "@/lib/client";
import { messageLink } from "@/lib/message-thread";
import { REACTIONS } from "@/lib/prefs";
import { BotAvatarIcon } from "./avatar";
import type { ListBot } from "./bot-list";

/**
 * A bot conversation's message furniture in Grok Bot's layout (measured from its reference, 18 Dec 2026): centred
 * day/time separators instead of per-message names and times, and the hover actions beside each bubble (react, reply
 * and "..." to the right of a bot's message; "..." and forward to the left of mine).
 */

const sameDay = (a: Date, b: Date) =>
  a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

/** "Today 10:56 AM", "Yesterday 4:10 PM", "Wed, Dec 16 8:13 AM" (an older year adds it). */
export function dayLabel(v: string | Date, now = new Date()): string {
  const d = new Date(v);
  const t = d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  if (sameDay(d, now)) return `Today ${t}`;
  const y = new Date(now);
  y.setDate(now.getDate() - 1);
  if (sameDay(d, y)) return `Yesterday ${t}`;
  const day = d.toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    ...(d.getFullYear() !== now.getFullYear() ? { year: "numeric" } : {}),
  });
  return `${day} ${t}`;
}

/** A separator goes before the first message, on a new day, and after a pause of an hour or more. */
export function needsSeparator(prev: { createdAt: string } | undefined, cur: { createdAt: string }): boolean {
  if (!prev) return true;
  const a = new Date(prev.createdAt);
  const b = new Date(cur.createdAt);
  return !sameDay(a, b) || b.getTime() - a.getTime() >= 60 * 60 * 1000;
}

export interface MenuItem {
  label: string;
  run: () => void | Promise<void>;
  danger?: boolean;
}

function useOutside(open: boolean, close: () => void) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) close();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        close();
      }
    };
    document.addEventListener("mousedown", down);
    document.addEventListener("keydown", key, true);
    return () => {
      document.removeEventListener("mousedown", down);
      document.removeEventListener("keydown", key, true);
    };
  }, [open, close]);
  return box;
}

/** The "..." menu: Copy and Copy request ID first (as in Grok Bot), then ours (thread, unread, link, share, delete). */
function MoreMenu({ items, side }: { items: MenuItem[]; side: "left" | "right" }) {
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  const box = useOutside(open, close);
  return (
    <div className="dm-pop-wrap" ref={box}>
      <button
        type="button"
        className="dm-act"
        aria-label="More actions"
        title="More"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <Ellipsis size={18} aria-hidden="true" />
      </button>
      {open && (
        <div className={`dm-menu ${side}`} role="menu">
          {items.map((it) => (
            <button
              key={it.label}
              type="button"
              role="menuitem"
              className={it.danger ? "danger" : ""}
              onClick={async () => {
                close();
                await it.run();
              }}
            >
              {it.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function ReactPicker({ current, onReact }: { current?: string; onReact: (e: string | null) => void }) {
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  const box = useOutside(open, close);
  return (
    <div className="dm-pop-wrap" ref={box}>
      <button
        type="button"
        className="dm-act"
        aria-label="React"
        title="React"
        aria-haspopup="true"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <SmilePlus size={18} aria-hidden="true" />
      </button>
      {open && (
        <fieldset className="dm-react">
          <legend className="sr-only">React</legend>
          {REACTIONS.map((e) => (
            <button
              key={e}
              type="button"
              aria-pressed={current === e}
              aria-label={`React ${e}`}
              onClick={() => {
                close();
                onReact(current === e ? null : e);
              }}
            >
              {e}
            </button>
          ))}
        </fieldset>
      )}
    </div>
  );
}

/** Forward my message to another bot: its conversation opens with the words in the message box, not yet sent. */
function ForwardMenu({ body, botId }: { body: string; botId: string }) {
  const [open, setOpen] = useState(false);
  const [bots, setBots] = useState<ListBot[] | null>(null);
  const router = useRouter();
  const close = () => setOpen(false);
  const box = useOutside(open, close);
  useEffect(() => {
    if (open && !bots)
      api<{ bots: ListBot[] }>("/api/bots")
        .then((r) => setBots(r.bots.filter((b) => b.id !== botId && b.enabled)))
        .catch(() => setBots([]));
  }, [open, bots, botId]);
  return (
    <div className="dm-pop-wrap" ref={box}>
      <button
        type="button"
        className="dm-act"
        aria-label="Forward to another bot"
        title="Forward"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <CornerUpRight size={18} aria-hidden="true" />
      </button>
      {open && (
        <div className="dm-menu left" role="menu" aria-label="Forward to">
          <p className="dm-menu-head">Forward to</p>
          {bots === null && <p className="dm-menu-head">Loading…</p>}
          {bots?.length === 0 && <p className="dm-menu-head">No other bots</p>}
          {bots?.map((b) => (
            <button
              key={b.id}
              type="button"
              role="menuitem"
              onClick={() => {
                close();
                router.push(`/ask/bots/dm/${b.id}?draft=${encodeURIComponent(body.slice(0, 4000))}`);
              }}
            >
              <BotAvatarIcon bot={b} size={18} /> {b.name}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** Copy text, saying so in a small live note next to the actions. */
export function useCopy() {
  const [done, setDone] = useState("");
  const copy = async (text: string, what = "Copied") => {
    try {
      await navigator.clipboard.writeText(text);
      setDone(what);
    } catch {
      setDone("Couldn't copy");
    }
    setTimeout(() => setDone(""), 1500);
  };
  return { done, copy };
}

/** The hover actions beside one bubble. */
export function DmActions(p: {
  m: { id: string; body: string; runId: string | null; authorName: string };
  mine: boolean;
  botId: string;
  reaction?: string;
  canAct: boolean;
  unread: boolean;
  onReact: (e: string | null) => void;
  onReply: () => void;
  onThread: () => void;
  onMark: (on: boolean) => Promise<void>;
  onShare?: () => void;
  onDelete?: () => void;
}) {
  const { done, copy } = useCopy();
  const items: MenuItem[] = [
    { label: "Copy", run: () => copy(p.m.body) },
    { label: "Copy request ID", run: () => copy(p.m.runId ?? p.m.id, "Request ID copied") },
    ...(p.canAct ? [{ label: "Reply in thread", run: p.onThread }] : []),
    { label: p.unread ? "Mark read" : "Mark unread", run: () => p.onMark(!p.unread) },
    { label: "Copy link", run: () => copy(messageLink(window.location.href, p.m.id), "Link copied") },
    ...(p.onShare ? [{ label: "Share in a chat room", run: p.onShare }] : []),
    ...(p.onDelete ? [{ label: "Delete", run: p.onDelete, danger: true }] : []),
  ];
  return (
    <div className={`dm-acts ${p.mine ? "mine" : ""}`}>
      {p.mine ? (
        <>
          <MoreMenu items={items} side="left" />
          {p.canAct && <ForwardMenu body={p.m.body} botId={p.botId} />}
        </>
      ) : (
        <>
          {p.canAct && <ReactPicker current={p.reaction} onReact={p.onReact} />}
          {p.canAct && (
            <button
              type="button"
              className="dm-act"
              aria-label={`Reply to ${p.m.authorName}`}
              title="Reply"
              onMouseDown={(e) => e.preventDefault()}
              onClick={p.onReply}
            >
              <Reply size={18} aria-hidden="true" />
            </button>
          )}
          <MoreMenu items={items} side="right" />
        </>
      )}
      {done && (
        <span className="dm-done" role="status">
          {done}
        </span>
      )}
    </div>
  );
}
