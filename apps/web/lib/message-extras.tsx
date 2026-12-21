"use client";

import { type RefObject, useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Icon } from "@/app/(app)/ask/bots/bot/icons";
import { api } from "./client";
import { messageLink } from "./message-thread";
import { type QuickReply, quickReplyMessage } from "./quick-replies";

export interface ActionMsg {
  id: string;
  body: string;
  authorName: string;
  replyTo?: string | null;
}

/** Marked-unread ids for a conversation, and the call that flips one. */
export function useUnread() {
  const [unread, setUnread] = useState<string[]>([]);
  const mark = useCallback(async (id: string, on: boolean) => {
    const r = await api("/api/me/unread", { method: "POST", json: { messageId: id, unread: on } });
    setUnread(r.unread ?? []);
  }, []);
  return { unread, setUnread, mark };
}

/** ?m=<message id> in the address: scroll to that message once it is on the page and outline it. */
export function useJumpToMessage(loaded: number) {
  const [target, setTarget] = useState<string | null>(null);
  useEffect(() => {
    setTarget(new URLSearchParams(window.location.search).get("m"));
  }, []);
  useEffect(() => {
    if (!target || !loaded) return;
    const el = document.getElementById(`m-${target}`);
    if (!el) return;
    el.scrollIntoView?.({ block: "center" });
    el.classList.add("msg-target");
  }, [target, loaded]);
}

/** Reply in thread, quote, mark unread, copy, link: the row of small actions on a message. */
export function MessageActions(p: {
  m: ActionMsg;
  unread: boolean;
  canReply: boolean;
  onReply: () => void;
  onMark: (on: boolean) => Promise<void>;
  /** Quote this message (the selected part of it, else its start) above the message box. */
  onQuote?: (q: Quote) => void;
}) {
  const [done, setDone] = useState("");
  const flash = (what: string) => {
    setDone(what);
    setTimeout(() => setDone(""), 1500);
  };
  const copy = async (text: string, what: string) => {
    try {
      await navigator.clipboard.writeText(text);
      flash(what);
    } catch {
      flash("Couldn't copy");
    }
  };
  // Small icons shown on hover or focus (Grok Bot's message actions); each keeps its name for screen readers.
  return (
    <span className="msg-actions">
      {p.canReply && (
        <button
          type="button"
          className="icon-btn"
          aria-label={`Reply to ${p.m.authorName} in a thread`}
          title="Reply"
          onClick={p.onReply}
        >
          <Icon name="reply" size={15} />
        </button>
      )}
      {p.canReply && p.onQuote && (
        <button
          type="button"
          className="icon-btn"
          aria-label={`Quote ${p.m.authorName}'s message in your reply`}
          title="Quote"
          // keep a selection inside the message: it is what gets quoted
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => p.onQuote?.(quoteOf(p.m))}
        >
          <Icon name="quote" size={15} />
        </button>
      )}
      <button
        type="button"
        className="icon-btn"
        aria-pressed={p.unread}
        aria-label={p.unread ? "Mark read" : "Mark unread"}
        title={p.unread ? "Mark read" : "Mark unread"}
        onClick={() => p.onMark(!p.unread).catch(() => flash("Couldn't save"))}
      >
        <Icon name="unread" size={15} />
      </button>
      <button
        type="button"
        className="icon-btn"
        aria-label="Copy"
        title="Copy"
        onClick={() => copy(p.m.body, "Copied")}
      >
        <Icon name="copy" size={15} />
      </button>
      <button
        type="button"
        className="icon-btn"
        aria-label="Copy a link to this message"
        title="Copy link"
        onClick={() => copy(messageLink(window.location.href, p.m.id), "Link copied")}
      >
        <Icon name="link" size={15} />
      </button>
      {done && (
        <span className="note" role="status">
          {done}
        </span>
      )}
    </span>
  );
}

/** A bot's lettered choices as buttons; pressing one sends it as the person's next message. */
export function QuickReplies(p: { choices: QuickReply[]; disabled?: boolean; onPick: (text: string) => void }) {
  if (!p.choices.length) return null;
  return (
    <div className="quick-replies" data-testid="quick-replies">
      {p.choices.map((c) => (
        <button
          key={c.letter}
          type="button"
          className="btn g"
          disabled={p.disabled}
          onClick={() => p.onPick(quickReplyMessage(c))}
        >
          <b>{c.letter}</b> {c.text}
        </button>
      ))}
    </div>
  );
}

/** Above the message box while a thread reply is being written. */
export function ReplyingTo(p: { m: ActionMsg | null; onCancel: () => void }) {
  if (!p.m) return null;
  return (
    <p className="note replying-to" role="status">
      Replying in thread to {p.m.authorName}: {p.m.body.slice(0, 80)}
      {p.m.body.length > 80 ? "…" : ""}{" "}
      <button type="button" className="icon-btn" onClick={p.onCancel}>
        Cancel
      </button>
    </p>
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Select-to-reply (Grok Bot / ChatGPT style): select words in a message, press Reply, and they sit above the
// message box; the sent message shows them, linked to where they came from, and the bot reads them with the reply.

/** A part of a message being answered (POST .../messages { quote: { messageId, text } }). */
export interface Quote {
  messageId: string;
  text: string;
  author: string;
}

export const QUOTE_MAX = 500;

/** The message element (id="m-<message id>") a DOM node is inside, if any. */
function messageOf(n: Node | null): HTMLElement | null {
  const el = n instanceof Element ? n : n?.parentElement;
  return (el?.closest?.('[id^="m-"].msg') as HTMLElement | null) ?? null;
}

/** The selected text when it lies inside one message, else null. */
export function selectedQuote(sel: Selection | null, authorOf: (id: string) => string | undefined): Quote | null {
  if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
  const a = messageOf(sel.anchorNode);
  if (!a || a !== messageOf(sel.focusNode)) return null;
  // never the message's own header or buttons
  if ((sel.anchorNode as Element | null)?.parentElement?.closest?.(".who, .msg-actions")) return null;
  const text = sel.toString().replace(/\s+\n/g, "\n").trim();
  if (!text) return null;
  const id = a.id.slice(2);
  return { messageId: id, text: text.slice(0, QUOTE_MAX), author: authorOf(id) ?? "" };
}

/** Quote a message: the part selected inside it, else its start. */
export function quoteOf(m: ActionMsg): Quote {
  const sel = typeof window !== "undefined" ? selectedQuote(window.getSelection(), () => m.authorName) : null;
  if (sel && sel.messageId === m.id) return sel;
  const t = m.body.trim();
  return { messageId: m.id, text: t.length > 200 ? `${t.slice(0, 200)}…` : t, author: m.authorName };
}

/** Watches the page's selection inside `scope`: the quote it would make and where to show the Reply button. */
export function useSelectReply(scope: RefObject<HTMLElement | null>, authorOf: (id: string) => string | undefined) {
  const [pending, setPending] = useState<{ quote: Quote; x: number; y: number } | null>(null);
  useEffect(() => {
    const update = () => {
      const sel = window.getSelection();
      const q = selectedQuote(sel, authorOf);
      if (!q || !sel || !scope.current?.contains(sel.anchorNode)) return setPending(null);
      const r = sel.getRangeAt(0).getBoundingClientRect?.();
      setPending({ quote: q, x: r ? r.left + r.width / 2 : 0, y: r ? r.top : 0 });
    };
    document.addEventListener("selectionchange", update);
    return () => document.removeEventListener("selectionchange", update);
  }, [scope, authorOf]);
  return { pending, clear: () => setPending(null) };
}

/**
 * The floating Reply button over a selection. It keeps the selection (mouse down does not take focus away), and on
 * a keyboard Alt+R (Option+R) does the same while text is selected.
 */
export function SelectReplyButton(p: {
  pending: { quote: Quote; x: number; y: number } | null;
  onQuote: (q: Quote) => void;
}) {
  const { pending, onQuote } = p;
  useEffect(() => {
    if (!pending) return;
    const key = (e: KeyboardEvent) => {
      if (e.altKey && (e.key === "r" || e.key === "R" || e.code === "KeyR")) {
        e.preventDefault();
        onQuote(pending.quote);
      }
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [pending, onQuote]);
  if (!pending) return null;
  // on the page itself, so no chat layout (grid, flex, transforms) moves or stretches it
  return createPortal(
    <button
      type="button"
      className="select-reply"
      style={{ left: Math.max(8, pending.x), top: Math.max(8, pending.y - 44) }}
      aria-label="Reply quoting the selected text (Alt+R)"
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => onQuote(pending.quote)}
    >
      <Icon name="quote" size={14} /> Reply
    </button>,
    document.body,
  );
}

/** Above the message box: the quoted words, with a way to drop them. */
export function QuoteBar(p: { quote: Quote | null; onCancel: () => void; you?: string }) {
  if (!p.quote) return null;
  return (
    <div className="quote-bar" role="status">
      <span className="quote-bar-text">
        <span className="note">Replying to {p.quote.author === p.you ? "your message" : p.quote.author}</span>
        <q>{p.quote.text}</q>
      </span>
      <button type="button" className="icon-btn" aria-label="Remove the quote" onClick={p.onCancel}>
        ×
      </button>
    </div>
  );
}

/** On a sent message: what it answers, linked to the message it came from (scrolls there and outlines it). */
export function QuotedBlock(p: { q: { messageId: string; text: string; author: string }; you?: string }) {
  const jump = (e: React.MouseEvent) => {
    const el = document.getElementById(`m-${p.q.messageId}`);
    if (!el) return;
    e.preventDefault();
    el.scrollIntoView?.({ block: "center", behavior: "smooth" });
    el.classList.remove("msg-target");
    void el.offsetWidth;
    el.classList.add("msg-target");
  };
  return (
    <a className="msg-quote" href={`#m-${p.q.messageId}`} onClick={jump}>
      <span className="note">{p.q.author === p.you ? "You" : p.q.author}</span>
      <span className="msg-quote-text">{p.q.text}</span>
    </a>
  );
}

/** The quote a message carries, if any. */
export function quoteIn(attachments: unknown): Quote | null {
  if (!Array.isArray(attachments)) return null;
  const q = attachments.find((a) => a && typeof a === "object" && (a as { type?: unknown }).type === "quote");
  return q ? (q as Quote) : null;
}
