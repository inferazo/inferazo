"use client";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { AnswerMarkdown } from "@/lib/answer-markdown";
import { ApprovalCard, type CardApproval } from "@/lib/approval-card";
import type { BotAvatar } from "@/lib/bot-avatar";
import { CheckNote, type CheckView } from "@/lib/check-note";
import { api, plural } from "@/lib/client";
import { FormCard, type FormCardData } from "@/lib/form-card";
import { askConfirm } from "@/lib/in-page-dialog";
import {
  MessageActions,
  QuickReplies,
  type Quote,
  QuoteBar,
  QuotedBlock,
  quoteIn,
  ReplyingTo,
  SelectReplyButton,
  useJumpToMessage,
  useSelectReply,
  useUnread,
} from "@/lib/message-extras";
import { threadOrder } from "@/lib/message-thread";
import { hideOpenChoices, splitQuickReplies } from "@/lib/quick-replies";
import { applyMention, canDelete, mentionMatches, mentionQuery, mergeMessages, reconcile } from "@/lib/room-messages";
import { BotAvatarIcon } from "../../bot/avatar";
import { BotList } from "../../bot/bot-list";
import { type ComputerAttachment, ComputerChatCard } from "../../bot/computer-card";
import { SourceChips, type SourcesAttachment } from "../../bot/handoff";
import { Icon } from "../../bot/icons";

interface Msg {
  id: string;
  seq: number;
  authorType: "user" | "bot" | "system";
  authorId: string | null;
  authorName: string;
  body: string;
  runId: string | null;
  approvalId: string | null;
  formId?: string | null;
  /** thinking | streaming while a bot's reply is in progress; null when final. */
  state: "thinking" | "streaming" | null;
  activity: string | null;
  /** The checker model's review of a bot's reply (shown under it). */
  check?: CheckView | null;
  /** Reply in thread: the id of the thread's first message. */
  replyTo?: string | null;
  /** A quoted part of an earlier message (select-to-reply), among other attachments. */
  attachments?: { type: string }[] | null;
  createdAt: string;
}
type Ap = CardApproval;
interface RoomRow {
  id: string;
  slug: string;
  title: string;
  botIds: string[];
}

const time = (v: string) => new Date(v).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });

export default function BotRoom() {
  const slug = String(useParams<{ room: string }>().room ?? "general");
  const router = useRouter();
  const [rooms, setRooms] = useState<RoomRow[]>([]);
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [aps, setAps] = useState<Record<string, Ap>>({});
  const [forms, setForms] = useState<Record<string, FormCardData>>({});
  const [bots, setBots] = useState<{ id: string; name: string; avatar?: Partial<BotAvatar> | null }[]>([]);
  const [text, setText] = useState("");
  const [live, setLive] = useState(false);
  const [err, setErr] = useState("");
  const [newRoom, setNewRoom] = useState("");
  const [me, setMe] = useState<{ id: string; admin: boolean } | null>(null);
  /** Notes only this person sees, under their own message (e.g. no bot was mentioned). Never stored. */
  const [hints, setHints] = useState<Record<string, string>>({});
  const [caret, setCaret] = useState(0);
  const [pick, setPick] = useState(0);
  const [pickClosed, setPickClosed] = useState(false);
  const box = useRef<HTMLTextAreaElement>(null);
  const msgBox = useRef<HTMLDivElement>(null);
  /** Select-to-reply: the words being answered, shown above the message box and sent with the message. */
  const [quote, setQuote] = useState<Quote | null>(null);
  const myName = msgs.find((m) => m.authorType === "user" && m.authorId === me?.id)?.authorName;
  const authorOf = useCallback((id: string) => msgs.find((m) => m.id === id)?.authorName, [msgs]);
  const selecting = useSelectReply(msgBox, authorOf);
  const takeQuote = useCallback(
    (q: Quote) => {
      setQuote(q);
      selecting.clear();
      window.getSelection()?.removeAllRanges();
      box.current?.focus();
    },
    [selecting],
  );
  const last = useRef(0);
  const end = useRef<HTMLDivElement>(null);
  const [replyTo, setReplyTo] = useState<Msg | null>(null);
  const { unread, setUnread, mark } = useUnread();
  useJumpToMessage(msgs.length);

  const fetchNew = useCallback(async () => {
    const r = await api(`/api/bots/rooms/${slug}/messages?after=${last.current}`);
    setBots(r.bots);
    if (r.me) setMe(r.me);
    if (r.unread?.length) setUnread((cur) => [...new Set([...cur, ...(r.unread as string[])])]);
    if (r.messages.length) {
      last.current = r.messages[r.messages.length - 1].seq;
      setMsgs((cur) => mergeMessages(cur, r.messages as Msg[]));
    }
    if (r.approvals.length) setAps((cur) => ({ ...cur, ...Object.fromEntries(r.approvals.map((a: Ap) => [a.id, a])) }));
    if (r.forms?.length)
      setForms((cur) => ({ ...cur, ...Object.fromEntries(r.forms.map((f: FormCardData) => [f.id, f])) }));
  }, [slug, setUnread]);

  // Approval cards change state without a new message in some cases (expiry); refresh them on each change.
  const refreshAll = useCallback(async () => {
    const r = await api(`/api/bots/rooms/${slug}/messages?after=0`);
    setAps(Object.fromEntries(r.approvals.map((a: Ap) => [a.id, a])));
    setForms(Object.fromEntries((r.forms ?? []).map((f: FormCardData) => [f.id, f])));
    // Someone may have deleted a message: drop what the server no longer has.
    setMsgs((cur) => reconcile(cur, r.messages as Msg[]));
  }, [slug]);

  useEffect(() => {
    last.current = 0;
    setMsgs([]);
    setAps({});
    setForms({});
    setHints({});
    setErr("");
    api("/api/bots/rooms")
      .then((r) => setRooms(r.rooms))
      .catch(() => {});
    fetchNew().catch((e) => setErr(e.message));
    const es = new EventSource(`/api/bots/rooms/${slug}/stream`);
    es.addEventListener("ready", () => setLive(true));
    // A streaming reply wakes the room several times a second: new and changed messages come with fetchNew (each
    // change takes a new seq); the full refresh (approval states, deletions) runs once things settle.
    let settle: ReturnType<typeof setTimeout> | undefined;
    es.addEventListener("change", () => {
      fetchNew().catch(() => {});
      clearTimeout(settle);
      settle = setTimeout(() => refreshAll().catch(() => {}), 1200);
    });
    es.onerror = () => setLive(false);
    return () => {
      clearTimeout(settle);
      es.close();
    };
  }, [slug, fetchNew, refreshAll]);

  const count = msgs.length;
  useEffect(() => {
    if (count) end.current?.scrollIntoView({ block: "end" });
  }, [count]);

  async function send(quick?: string) {
    const body = (quick ?? text).trim();
    if (!body) return;
    setErr("");
    try {
      const r = await api(`/api/bots/rooms/${slug}/messages`, {
        method: "POST",
        json: {
          body,
          replyTo: replyTo?.id ?? null,
          ...(quote ? { quote: { messageId: quote.messageId, text: quote.text } } : {}),
        },
      });
      setReplyTo(null);
      setQuote(null);
      if (quick === undefined) {
        setText("");
        setCaret(0);
      }
      if (r.hint) setHints((cur) => ({ ...cur, [r.message.id]: r.hint }));
      await fetchNew();
    } catch (x) {
      setErr((x as Error).message);
    }
  }

  /** Approve (Send, with the person's edits to a draft card) or reject (Not now / Discard). Throws for the card. */
  async function decide(id: string, decision: "approve" | "reject", edits?: Record<string, string>) {
    await api(`/api/bots/approvals/${id}`, { method: "POST", json: { decision, edits } });
    await refreshAll().catch(() => {});
  }

  async function removeMessage(m: Msg) {
    const what =
      m.authorType === "user" && m.authorId === me?.id ? "your message" : `this message from ${m.authorName}`;
    if (
      !(await askConfirm({
        message: `Delete ${what}? Everyone in the room stops seeing it.`,
        confirmLabel: "Delete",
        danger: true,
      }))
    )
      return;
    setErr("");
    try {
      await api(`/api/bots/rooms/${slug}/messages/${m.id}`, { method: "DELETE" });
      setMsgs((cur) => cur.filter((x) => x.id !== m.id));
    } catch (x) {
      setErr((x as Error).message);
    }
  }

  async function makeRoom() {
    try {
      const r = await api("/api/bots/rooms", { method: "POST", json: { title: newRoom } });
      setNewRoom("");
      router.push(`/ask/bots/room/${r.room.slug}`);
    } catch (x) {
      setErr((x as Error).message);
    }
  }

  const q = mentionQuery(text, caret);
  const picks = q === null || pickClosed ? [] : mentionMatches(q, bots).slice(0, 6);
  function choose(name: string) {
    const r = applyMention(text, caret, name);
    setText(r.text);
    setCaret(r.caret);
    setPick(0);
    requestAnimationFrame(() => {
      box.current?.focus();
      box.current?.setSelectionRange(r.caret, r.caret);
    });
  }

  const room = rooms.find((r) => r.slug === slug);
  const lastRequest = new Map<string, string>();
  for (const m of msgs) if (m.approvalId && m.authorType === "bot") lastRequest.set(m.approvalId, m.id);

  return (
    <div className="chatwrap botroom">
      <div>
        <p className="note" style={{ margin: "0 0 6px" }}>
          Rooms
        </p>
        {rooms.map((r) => (
          <Link key={r.id} href={`/ask/bots/room/${r.slug}`} className={`ci ${r.slug === slug ? "on" : ""}`}>
            <b># {r.title}</b>
            <small>{r.botIds.length ? plural(r.botIds.length, "bot") : "every bot"}</small>
          </Link>
        ))}
        <div className="row" style={{ marginTop: 8 }}>
          <input
            aria-label="New room"
            placeholder="new room"
            value={newRoom}
            onChange={(e) => setNewRoom(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && newRoom.trim() && makeRoom()}
          />
        </div>
        <p className="note" style={{ margin: "14px 0 6px" }}>
          Bots · talk to one directly
        </p>
        <BotList />
        <p className="note" style={{ marginTop: 12 }}>
          Bots answer when @mentioned. Rooms are private to their members; everything stays in this workspace.
        </p>
      </div>
      <div>
        <h3># {room?.title ?? slug}</h3>
        <p className="note">
          Bots here:{" "}
          {bots.length
            ? bots.map((b, i) => (
                <span key={b.id}>
                  {i > 0 && ", "}
                  <Link href={`/ask/bots/dm/${b.id}`} title={`Talk to ${b.name} directly`}>
                    @{b.name}
                  </Link>
                </span>
              ))
            : "none yet"}{" "}
          · <span className={live ? "ok" : "am"}>{live ? "live" : "connecting…"}</span>
        </p>
        <div className="msgs" aria-live="polite" ref={msgBox}>
          {threadOrder(msgs).map((m) => {
            // A bot's computer task in a room (computer-chat.ts writes into the run's room): its status line shows what
            // the bot is doing and goes once the answer is in, as in a bot's own chat.
            const status = m.attachments?.find(
              (f): f is ComputerAttachment => f.type === "computer" && (f as ComputerAttachment).kind === "status",
            );
            if (status && (status.done || !m.body)) return null;
            const a = m.approvalId ? aps[m.approvalId] : undefined;
            const card = a && m.authorType === "bot" && lastRequest.get(a.id) === m.id;
            const final = m.authorType === "bot" && !m.state;
            const quick = final ? splitQuickReplies(m.body) : { body: hideOpenChoices(m.body), choices: [] };
            return (
              <div
                key={m.id}
                id={`m-${m.id}`}
                className={`msg ${m.authorType} ${card && a.status === "pending" ? "ask" : ""} ${
                  m.replyTo ? "msg-reply" : ""
                } ${unread.includes(m.id) ? "msg-unread" : ""}`}
              >
                {(m.authorType !== "system" || canDelete(m, me)) && (
                  <div className="who">
                    {m.authorType !== "system" && (
                      <>
                        {m.authorType === "bot" && m.authorId && (
                          <BotAvatarIcon
                            bot={bots.find((b) => b.id === m.authorId) ?? { id: m.authorId, name: m.authorName }}
                            size={20}
                          />
                        )}{" "}
                        <b>{m.authorName}</b> · {time(m.createdAt)}
                      </>
                    )}
                    {m.authorType !== "system" && !m.state && (
                      <MessageActions
                        m={m}
                        unread={unread.includes(m.id)}
                        canReply
                        onReply={() => {
                          setReplyTo(m);
                          box.current?.focus();
                        }}
                        onQuote={takeQuote}
                        onMark={(on) => mark(m.id, on)}
                      />
                    )}
                    {canDelete(m, me) && (
                      <button
                        type="button"
                        className="icon-btn msg-del"
                        aria-label={`Delete message from ${m.authorName}`}
                        title="Delete message"
                        onClick={() => removeMessage(m)}
                      >
                        <Icon name="trash" size={15} />
                      </button>
                    )}
                  </div>
                )}
                {m.state === "thinking" || (m.state === "streaming" && !m.body) ? (
                  <p className="note msg-working" role="status">
                    {m.authorName} is thinking…
                  </p>
                ) : m.authorType === "system" ? (
                  m.body
                ) : (
                  <>
                    {quoteIn(m.attachments) && <QuotedBlock q={quoteIn(m.attachments)!} you={myName} />}
                    <AnswerMarkdown text={quick.body} citations={[]} streaming={m.state === "streaming"} />
                  </>
                )}
                {/* Only the newest message's choices are live: older ones were already answered or passed over. */}
                {m.id === msgs.at(-1)?.id && <QuickReplies choices={quick.choices} onPick={(t) => send(t)} />}
                {m.state && m.activity && <p className="note msg-activity">{m.activity}</p>}
                {m.authorType === "bot" &&
                  !m.state &&
                  m.attachments
                    ?.filter((f): f is SourcesAttachment => f.type === "sources")
                    .map((f) => <SourceChips key="sources" a={f} />)}
                {/* The computer's cards: the step's Approve / Deny, the result's recording and files, "I need you". */}
                {m.authorType === "bot" &&
                  !m.state &&
                  m.attachments
                    ?.filter(
                      (f): f is ComputerAttachment =>
                        f.type === "computer" && (f as ComputerAttachment).kind !== "status",
                    )
                    .map((f) => (
                      <ComputerChatCard
                        key={`${f.sessionId}-${f.kind}`}
                        a={f}
                        canAct
                        admin={!!me?.admin}
                        onOpenComputer={() => router.push(`/ask/bots/dm/${m.authorId}?computer=1`)}
                      />
                    ))}
                {m.authorType === "bot" && !m.state && <CheckNote check={m.check} />}
                {card && (
                  <div style={{ marginTop: 8 }}>
                    <ApprovalCard a={a} compact messageBody={m.body} onDecide={(d, edits) => decide(a.id, d, edits)} />
                  </div>
                )}
                {m.formId && m.authorType === "bot" && forms[m.formId] && (
                  <div style={{ marginTop: 8 }}>
                    <FormCard f={forms[m.formId]!} compact onDone={() => refreshAll().catch(() => {})} />
                  </div>
                )}
                {hints[m.id] && (
                  <p className="note am msg-hint" role="status">
                    {hints[m.id]}
                  </p>
                )}
              </div>
            );
          })}
          {!msgs.length && (
            <p className="note">
              Nothing here yet.{" "}
              {bots.length === 1
                ? `Write a message and ${bots[0]!.name} answers.`
                : `Try “@${bots[0]?.name ?? "Bot"} …”.`}
            </p>
          )}
          <div ref={end} />
        </div>
        {err && <p className="err">{err}</p>}
        <SelectReplyButton pending={selecting.pending} onQuote={takeQuote} />
        <ReplyingTo m={replyTo} onCancel={() => setReplyTo(null)} />
        <QuoteBar quote={quote} you={myName} onCancel={() => setQuote(null)} />
        <div className="row" style={{ position: "relative" }}>
          {picks.length > 0 && (
            <div className="mention-pick" role="listbox" aria-label="Mention a bot">
              {picks.map((b, i) => (
                <button
                  key={b.id}
                  type="button"
                  role="option"
                  aria-selected={i === pick}
                  className={i === pick ? "on" : ""}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => choose(b.name)}
                >
                  @{b.name}
                </button>
              ))}
            </div>
          )}
          <textarea
            ref={box}
            aria-label="Message"
            rows={2}
            style={{ flex: 1 }}
            value={text}
            placeholder={
              bots.length === 1
                ? `Message ${bots[0]!.name}…`
                : bots[0]
                  ? `@${bots[0].name} … (type @ to pick a bot)`
                  : "Write a message"
            }
            onChange={(e) => {
              setText(e.target.value);
              setCaret(e.target.selectionStart ?? e.target.value.length);
              setPick(0);
              setPickClosed(false);
            }}
            onSelect={(e) => setCaret((e.target as HTMLTextAreaElement).selectionStart ?? 0)}
            onKeyDown={(e) => {
              if (picks.length) {
                if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                  e.preventDefault();
                  setPick((p) => (p + (e.key === "ArrowDown" ? 1 : picks.length - 1)) % picks.length);
                  return;
                }
                if (e.key === "Enter" || e.key === "Tab") {
                  e.preventDefault();
                  choose(picks[Math.min(pick, picks.length - 1)]!.name);
                  return;
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  setPickClosed(true);
                  return;
                }
              }
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                send();
              }
            }}
          />
          <button type="button" className="btn" onClick={() => send()} disabled={!text.trim()}>
            Send
          </button>
        </div>
      </div>
    </div>
  );
}
