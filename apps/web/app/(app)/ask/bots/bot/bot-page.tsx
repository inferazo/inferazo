"use client";
import "./bot-page.css";
import { ArrowDown, ArrowUp, CircleDot, Paperclip, Plus, Share } from "lucide-react";
import Link from "next/link";
import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { AnswerMarkdown } from "@/lib/answer-markdown";
import { ApprovalCard, type CardApproval } from "@/lib/approval-card";
import { accentOf, botAvatar } from "@/lib/bot-avatar";
import type { CallPrefs } from "@/lib/bot-call";
import { CheckNote, type CheckView } from "@/lib/check-note";
import { api } from "@/lib/client";
import { FormCard, type FormCardData } from "@/lib/form-card";
import { askConfirm } from "@/lib/in-page-dialog";
import {
  QuickReplies,
  type Quote,
  QuoteBar,
  QuotedBlock,
  quoteIn,
  quoteOf,
  ReplyingTo,
  SelectReplyButton,
  useJumpToMessage,
  useSelectReply,
  useUnread,
} from "@/lib/message-extras";
import { threadOrder } from "@/lib/message-thread";
import { hideOpenChoices, splitQuickReplies } from "@/lib/quick-replies";
import { canDelete, mergeMessages, reconcile } from "@/lib/room-messages";
import { useStickToBottom } from "@/lib/stick-to-bottom";
import { TeachModal } from "../../teach/teach-modal";
import { BotAvatarIcon } from "./avatar";
import { BotPanel, type PanelBot, type VoiceChange } from "./bot-panel";
import { CallSlot } from "./call";
import { CallCard, type CallMeta, callBlocks, shownBody } from "./call-card";
import { type ComputerAttachment, ComputerChatCard } from "./computer-card";
import { ComputerPanel } from "./computer-panel";
import { DmActions, dayLabel, needsSeparator } from "./dm-message";
import { type HandoffAttachment, HandoffLine, OtherBotName, SourceChips, type SourcesAttachment } from "./handoff";
import { Icon } from "./icons";
import { ANSWER_EVENT } from "./voice";

export interface Msg {
  /** Reply in thread: the id of the thread's first message. */
  replyTo?: string | null;
  id: string;
  seq: number;
  authorType: "user" | "bot" | "system";
  authorId: string | null;
  authorName: string;
  body: string;
  runId: string | null;
  approvalId: string | null;
  formId?: string | null;
  state: "thinking" | "streaming" | null;
  activity: string | null;
  /** The checker model's review of a bot's reply (shown under it). */
  check?: CheckView | null;
  /** Documents a person attached, or a bot's computer card (progress, approval, needs-you, result). */
  attachments:
    | (
        | { type: "document"; id: string; name: string }
        | ComputerAttachment
        | { type: "checkin"; routineId: string }
        | { type: "quote"; messageId: string; text: string; author: string }
        | HandoffAttachment
        | SourcesAttachment
      )[]
    | null;
  /** "voice" when the turn was spoken in a call (or the answer read aloud in one). */
  via?: string | null;
  /** The voice call this turn belongs to; the page shows a call's turns together as a call card. */
  callId?: string | null;
  createdAt: string;
}
type Ap = CardApproval;
export interface DmInfo {
  bot: PanelBot & { instructions: string };
  room: { slug: string; title: string };
  prefs: CallPrefs;
  readOnly: boolean;
  /** One conversation for everyone who may use the bot (its Sharing setting). */
  shared?: boolean;
  person: string | null;
  canEdit: boolean;
  others: { userId: string | null; email: string }[];
  /** Other bots that answer here when @mentioned or asked by this bot (their names and pictures). */
  colleagues?: { id: string; name: string; avatar?: PanelBot["avatar"] }[];
}
type Doc = { id: string; filename: string };

const time = (v: string) => new Date(v).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });

/** True at or below the width where the panel stops sitting beside the chat (Grok Bot: 918pt) and floats over it. */
function useNarrow(px = 918) {
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia(`(max-width: ${px}px)`);
    const on = () => setNarrow(mq.matches);
    on();
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, [px]);
  return narrow;
}

/**
 * A bot's page (Ask → Bots → a bot): my direct conversation with it, streamed like a chat room (same runs, approvals
 * and live events), with its panel (Activity, Library), its computer, Share and its settings one click away.
 * `extras` lets later pieces (voice) add composer buttons and the Library tab without touching this file's core.
 */
export function BotPage({
  botId,
  asUser,
  library,
  composerExtras,
  onBotMessage,
}: {
  botId: string;
  asUser?: string | null;
  library?: (bot: PanelBot, info: DmInfo) => React.ReactNode;
  composerExtras?: (ctx: {
    info: DmInfo;
    setText: (f: (t: string) => string) => void;
    send: (body: string) => Promise<void>;
    voice: string | null;
    msgs: Msg[];
    setErr: (e: string) => void;
  }) => React.ReactNode;
  onBotMessage?: (m: Msg) => void;
}) {
  const [info, setInfo] = useState<DmInfo | null>(null);
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [aps, setAps] = useState<Record<string, Ap>>({});
  const [forms, setForms] = useState<Record<string, FormCardData>>({});
  const [me, setMe] = useState<{ id: string; admin: boolean } | null>(null);
  const [text, setText] = useState("");
  const [replyTo, setReplyTo] = useState<Msg | null>(null);
  /** Select-to-reply: the words being answered, shown above the message box and sent with the message. */
  const [quote, setQuote] = useState<Quote | null>(null);
  const msgBox = useRef<HTMLDivElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const myName = msgs.find((m) => m.authorType === "user" && m.authorId === me?.id)?.authorName;
  const authorOf = useCallback((id: string) => msgs.find((m) => m.id === id)?.authorName, [msgs]);
  const selecting = useSelectReply(msgBox, authorOf);
  const takeQuote = useCallback(
    (q: Quote) => {
      setQuote(q);
      selecting.clear();
      window.getSelection()?.removeAllRanges();
      composer.current?.focus();
    },
    [selecting],
  );
  const { unread, setUnread, mark } = useUnread();
  useJumpToMessage(msgs.length);
  const [files, setFiles] = useState<Doc[]>([]);
  const [live, setLive] = useState(false);
  const [err, setErr] = useState("");
  const [hint, setHint] = useState("");
  const narrow = useNarrow();
  const [panel, setPanel] = useState<boolean | null>(null);
  const [computer, setComputer] = useState(false);
  const [teach, setTeach] = useState(false);
  const [share, setShare] = useState<Msg | null | "pick">(null);
  const [attach, setAttach] = useState(false);
  const [plus, setPlus] = useState(false);
  /** My reactions on these messages (message id → emoji); only I see them. */
  const [reactions, setReactions] = useState<Record<string, string>>({});
  const last = useRef(0);
  /** The first fetch of the history has answered: until then the page shows neither the intro nor messages. */
  const [loaded, setLoaded] = useState(false);
  // Open at the newest message and stay there as it grows, unless a ?m= link points at an older one.
  const { away, toBottom } = useStickToBottom(
    msgBox,
    loaded,
    typeof window === "undefined" || !new URLSearchParams(window.location.search).get("m"),
  );
  const seenFinal = useRef(new Set<string>());
  const onBot = useRef(onBotMessage);
  onBot.current = onBotMessage;

  // One right-hand panel at a time, as in Grok Bot: the bot's computer, else the bot's details.
  const panelOpen = (panel ?? false) && !computer;
  const openComputer = useCallback(() => {
    setComputer(true);
  }, []);
  const closeComputer = useCallback(() => {
    setComputer(false);
  }, []);

  useEffect(() => {
    setInfo(null);
    setErr("");
    api<DmInfo>(`/api/bots/${botId}/dm${asUser ? `?user=${encodeURIComponent(asUser)}` : ""}`)
      .then(setInfo)
      .catch((e) => setErr(e.message));
  }, [botId, asUser]);

  const slug = info?.room.slug;

  useEffect(() => {
    const u = new URL(window.location.href);
    const draft = u.searchParams.get("draft");
    // A room's computer card links here with ?computer=1 to show the bot's screen (rooms have no computer panel).
    const showComputer = u.searchParams.get("computer") === "1";
    if (!draft && !showComputer) return;
    if (draft) setText(draft.slice(0, 4000));
    if (showComputer) setComputer(true);
    u.searchParams.delete("draft");
    u.searchParams.delete("computer");
    window.history.replaceState(window.history.state, "", u.toString());
  }, []);

  const take = useCallback((list: Msg[], initial: boolean) => {
    for (const m of list)
      if (m.authorType === "bot" && !m.state && !isStatusLine(m) && !seenFinal.current.has(m.id)) {
        seenFinal.current.add(m.id);
        if (!initial) {
          onBot.current?.(m);
          window.dispatchEvent(new CustomEvent(ANSWER_EVENT, { detail: m }));
        }
      }
  }, []);

  const fetchNew = useCallback(async () => {
    if (!slug) return;
    const r = await api(`/api/bots/rooms/${slug}/messages?after=${last.current}`);
    if (r.me) setMe(r.me);
    if (r.unread?.length) setUnread((cur) => [...new Set([...cur, ...(r.unread as string[])])]);
    if (r.reactions) setReactions((cur) => ({ ...cur, ...(r.reactions as Record<string, string>) }));
    const initial = last.current === 0;
    if (r.messages.length) {
      last.current = r.messages[r.messages.length - 1].seq;
      setMsgs((cur) => mergeMessages(cur, r.messages as Msg[]));
      take(r.messages as Msg[], initial);
    }
    if (r.approvals.length) setAps((cur) => ({ ...cur, ...Object.fromEntries(r.approvals.map((a: Ap) => [a.id, a])) }));
    if (r.forms?.length)
      setForms((cur) => ({ ...cur, ...Object.fromEntries(r.forms.map((f: FormCardData) => [f.id, f])) }));
  }, [slug, take, setUnread]);

  const [calls, setCalls] = useState<CallMeta[]>([]);
  const loadCalls = useCallback(async () => {
    if (!slug) return;
    const r = await api<{ calls: CallMeta[] }>(`/api/bots/rooms/${slug}/calls`);
    setCalls(r.calls);
  }, [slug]);

  const refreshAll = useCallback(async () => {
    if (!slug) return;
    loadCalls().catch(() => {});
    const r = await api(`/api/bots/rooms/${slug}/messages?after=0`);
    setAps(Object.fromEntries(r.approvals.map((a: Ap) => [a.id, a])));
    setForms(Object.fromEntries((r.forms ?? []).map((f: FormCardData) => [f.id, f])));
    setMsgs((cur) => reconcile(cur, r.messages as Msg[]));
  }, [slug, loadCalls]);

  useEffect(() => {
    if (!slug) return;
    last.current = 0;
    seenFinal.current = new Set();
    setMsgs([]);
    setAps({});
    setForms({});
    setLoaded(false);
    fetchNew()
      .then(() => setLoaded(true))
      .catch((e) => setErr(e.message));
    loadCalls().catch(() => {});
    const es = new EventSource(`/api/bots/rooms/${slug}/stream`);
    es.addEventListener("ready", () => setLive(true));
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
  }, [slug, fetchNew, refreshAll, loadCalls]);

  const send = useCallback(
    async (raw: string) => {
      const body = raw.trim();
      if (!body || !slug) return;
      setErr("");
      setHint("");
      const r = await api(`/api/bots/rooms/${slug}/messages`, {
        method: "POST",
        json: {
          body,
          attachments: files.map((f) => ({ id: f.id })),
          replyTo: replyTo?.id ?? null,
          ...(quote ? { quote: { messageId: quote.messageId, text: quote.text } } : {}),
        },
      });
      setReplyTo(null);
      setQuote(null);
      setFiles([]);
      if (r.hint) setHint(r.hint);
      // What I just sent is the newest message: show it (and the answer as it comes) even if I had scrolled up.
      toBottom();
      await fetchNew();
    },
    [slug, files, fetchNew, replyTo, quote, toBottom],
  );

  async function submit() {
    try {
      const t = text;
      setText("");
      await send(t).catch((e) => {
        setText(t);
        throw e;
      });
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
    if (!(await askConfirm({ message: "Delete this message?", confirmLabel: "Delete", danger: true }))) return;
    try {
      await api(`/api/bots/rooms/${slug}/messages/${m.id}`, { method: "DELETE" });
      setMsgs((cur) => cur.filter((x) => x.id !== m.id));
    } catch (x) {
      setErr((x as Error).message);
    }
  }

  async function react(m: Msg, emoji: string | null) {
    const before = reactions;
    setReactions((cur) => {
      const next = { ...cur };
      if (emoji) next[m.id] = emoji;
      else delete next[m.id];
      return next;
    });
    try {
      await api("/api/me/reactions", { method: "POST", json: { messageId: m.id, emoji } });
    } catch (x) {
      setReactions(before);
      setErr((x as Error).message);
    }
  }

  /** The bot's voice and speed (admins; the server refuses others): the same values the call settings show. */
  async function setVoice(v: VoiceChange) {
    if (!info) return;
    const before = info.prefs;
    setInfo({
      ...info,
      prefs: {
        ...info.prefs,
        ...(v.voice !== undefined ? { voice: v.voice ?? undefined } : {}),
        ...(v.speed !== undefined ? { speed: v.speed } : {}),
        ...(v.language ? { language: v.language } : {}),
      },
    });
    try {
      const r = await api<{ prefs: DmInfo["prefs"] }>(`/api/bots/${botId}/dm`, { method: "PATCH", json: v });
      setInfo((i) => (i ? { ...i, prefs: r.prefs } : i));
    } catch (x) {
      setInfo((i) => (i ? { ...i, prefs: before } : i));
      setErr((x as Error).message);
    }
  }

  if (!info) return <p className="note">{err || "Loading…"}</p>;
  const bot = info.bot;
  const lastRequest = new Map<string, string>();
  for (const m of msgs) if (m.approvalId && m.authorType === "bot") lastRequest.set(m.approvalId, m.id);
  const answers = msgs.filter((m) => m.authorType === "bot" && !m.state && m.body && !isStatusLine(m));

  // Grok Bot's conversation: no names or times on messages; a centred day/time line before each group, and a bot's
  // consecutive messages stacked close together.
  const ordered = threadOrder(msgs);
  const prevOf = new Map<string, Msg | undefined>(ordered.map((m, i) => [m.id, ordered[i - 1]]));

  const renderMsg = (m: Msg) => {
    const prev = prevOf.get(m.id);
    const sep = needsSeparator(prev, m) ? <p className="dm-sep">{dayLabel(m.createdAt)}</p> : null;
    // Another bot answering here (asked by this bot or @mentioned): its picture and name over its bubble.
    const other =
      m.authorType === "bot" && m.authorId && m.authorId !== bot.id
        ? (info.colleagues?.find((b) => b.id === m.authorId) ?? { id: m.authorId, name: m.authorName })
        : null;
    const cont =
      !sep && prev?.authorType === "bot" && m.authorType === "bot" && (prev.authorId ?? "") === (m.authorId ?? "");
    const who = m.authorType === "user" ? (m.authorId === me?.id ? "You" : m.authorName) : m.authorName;
    // A computer task's status (Grok Bot style): one bubble saying what the bot is doing, replaced in place and gone
    // once the answer is in. The steps themselves are in the computer view, not the chat.
    if (isStatusLine(m)) {
      const st = m.attachments?.find((f) => f.type === "computer" && f.kind === "status") as ComputerAttachment;
      if (st.done || !m.body) return null;
      return (
        <Fragment key={m.id}>
          {sep}
          <div className={`dm-row bot ${cont ? "cont" : ""}`}>
            <div id={`m-${m.id}`} className="msg bot bp-status" role="status" data-testid="computer-status">
              <button
                type="button"
                className="bp-status-open"
                title="Watch the bot's computer"
                aria-label={`${m.body} Watch the bot's computer`}
                onClick={openComputer}
              >
                <span className="bp-status-dot" aria-hidden="true" />
                {m.body}
              </button>
            </div>
          </div>
        </Fragment>
      );
    }
    const a = m.approvalId ? aps[m.approvalId] : undefined;
    const card = a && m.authorType === "bot" && lastRequest.get(a.id) === m.id;
    const final = m.authorType === "bot" && !m.state;
    const quick = final ? splitQuickReplies(shownBody(m)) : { body: hideOpenChoices(shownBody(m)), choices: [] };
    const handoff = m.attachments?.find((f): f is HandoffAttachment => f.type === "handoff");
    if (m.authorType === "system")
      return (
        <Fragment key={m.id}>
          {sep}
          {handoff ? (
            <HandoffLine a={handoff} bots={info.colleagues ?? []} id={`m-${m.id}`} />
          ) : (
            <div id={`m-${m.id}`} className="msg system">
              {m.body}
            </div>
          )}
        </Fragment>
      );
    const mine = m.authorType === "user";
    return (
      <Fragment key={m.id}>
        {sep}
        <div className={`dm-row ${m.authorType} ${cont ? "cont" : ""} ${m.replyTo ? "msg-reply" : ""}`}>
          <div
            id={`m-${m.id}`}
            className={`msg ${m.authorType} ${card && a.status === "pending" ? "ask" : ""} ${
              unread.includes(m.id) ? "msg-unread" : ""
            }`}
          >
            {other && !cont ? <OtherBotName bot={other} /> : null}
            <span className="who sr-only">
              {who}, {dayLabel(m.createdAt)}:{" "}
            </span>
            {m.via === "voice" && (
              <span className="bp-via" title="Spoken in a voice call">
                <Icon name="wave" size={12} /> Voice
              </span>
            )}
            {m.state === "thinking" || (m.state === "streaming" && !m.body) ? (
              <p className="msg-working" role="status">
                <span className="dm-typing" aria-hidden="true">
                  <i />
                  <i />
                  <i />
                </span>
                <span className="sr-only">{m.authorName} is thinking…</span>
              </p>
            ) : (
              <>
                {quoteIn(m.attachments) && <QuotedBlock q={quoteIn(m.attachments)!} you={myName} />}
                <AnswerMarkdown text={quick.body} citations={[]} streaming={m.state === "streaming"} />
              </>
            )}
            {m.id === msgs.at(-1)?.id && !info.readOnly && (
              <QuickReplies
                choices={quick.choices}
                onPick={(t) => send(t).catch((e) => setErr((e as Error).message))}
              />
            )}
            {m.attachments?.some((f) => f.type === "document") ? (
              <div className="bp-attached">
                {m.attachments.map((f) =>
                  f.type === "document" ? (
                    <a
                      key={f.id}
                      className="bp-file"
                      href={`/api/documents/${f.id}/file`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      <Icon name="file" size={14} /> {f.name}
                    </a>
                  ) : null,
                )}
              </div>
            ) : null}
            {m.authorType === "bot" &&
              !m.state &&
              m.attachments?.map((f) =>
                f.type === "computer" ? (
                  <ComputerChatCard
                    key={`${f.sessionId}-${f.kind}`}
                    a={f}
                    canAct={!info.readOnly}
                    admin={!!me?.admin}
                    onOpenComputer={openComputer}
                  />
                ) : f.type === "checkin" && !info.readOnly ? (
                  <StopCheckins key={`ci-${f.routineId}`} routineId={f.routineId} />
                ) : f.type === "sources" ? (
                  <SourceChips key="sources" a={f} />
                ) : null,
              )}
            {m.state && m.activity && <p className="note msg-activity">{m.activity}</p>}
            {m.authorType === "bot" && !m.state && <CheckNote check={m.check} />}
            {card && (
              <div style={{ marginTop: 8 }}>
                <ApprovalCard
                  a={a}
                  compact
                  canDecide={!info.readOnly}
                  messageBody={m.body}
                  onDecide={(d, edits) => decide(a.id, d, edits)}
                />
              </div>
            )}
            {m.formId && m.authorType === "bot" && forms[m.formId] && (
              <div style={{ marginTop: 8 }}>
                <FormCard
                  f={{ ...forms[m.formId]!, canFill: forms[m.formId]!.canFill && !info.readOnly }}
                  compact
                  onDone={() => refreshAll().catch(() => {})}
                />
              </div>
            )}
            {reactions[m.id] && (
              <button
                type="button"
                className="dm-reacted"
                aria-label={`Your reaction ${reactions[m.id]}: remove`}
                title="Remove your reaction"
                onClick={() => react(m, null)}
              >
                {reactions[m.id]}
              </button>
            )}
          </div>
          {!m.state && (
            <DmActions
              m={m}
              mine={mine}
              botId={bot.id}
              reaction={reactions[m.id]}
              canAct={!info.readOnly}
              unread={unread.includes(m.id)}
              onReact={(e) => react(m, e)}
              onReply={() => takeQuote(quoteOf(m))}
              onThread={() => setReplyTo(m)}
              onMark={(on) => mark(m.id, on)}
              onShare={m.authorType === "bot" && m.body && !info.readOnly ? () => setShare(m) : undefined}
              onDelete={canDelete(m, me) && !info.readOnly ? () => removeMessage(m) : undefined}
            />
          )}
        </div>
      </Fragment>
    );
  };

  const blocks = callBlocks(ordered);
  // Reading further up: a round button just above the composer goes back to the newest message (and pins it again).
  const jump = away ? (
    <div className="bp-jump">
      <button
        type="button"
        className="bp-jump-btn"
        aria-label="Jump to the latest message"
        title="Jump to the latest message"
        onClick={toBottom}
      >
        <ArrowDown size={16} aria-hidden="true" />
      </button>
    </div>
  ) : null;
  // The bot's colour is the conversation's accent: my bubbles and the voice button (Settings > General > Accent).
  const acc = accentOf(botAvatar(bot).color);
  const accent = {
    "--acc-bot-bubble": acc.bubble,
    "--acc-bot-button": acc.button,
    "--acc-bot-ink": acc.buttonInk,
  } as React.CSSProperties;

  return (
    <div
      className={`botpage ${panelOpen ? "with-panel" : ""} ${computer ? "with-computer" : ""} ${narrow ? "narrow" : ""}`}
      style={accent}
    >
      <div className="bp-main">
        {/* No header bar (Grok Bot): a centred name pill that opens the details panel; Share and the computer on the
            right, floating over the conversation. */}
        <header className="bp-head">
          <button
            type="button"
            className="bp-chip"
            aria-expanded={panelOpen}
            title="View conversation details"
            onClick={() => setPanel(!panelOpen)}
          >
            <BotAvatarIcon bot={bot} size={18} />
            <span>{bot.name}</span>
            <span className="sr-only">{live ? "(live)" : "(connecting)"}</span>
          </button>
          <div className="bp-actions">
            {!info.readOnly && (
              <button
                type="button"
                className="bp-sharepill"
                disabled={!answers.length}
                aria-label="Share an answer in a chat room"
                title={answers.length ? "Share an answer in a chat room" : "Nothing to share yet"}
                onClick={() => setShare("pick")}
              >
                <Share size={16} aria-hidden="true" className="bp-share-ic" />
                <span className="bp-share-word">Share</span>
              </button>
            )}
            <button
              type="button"
              className="icon-btn bp-ib bp-pc-toggle"
              aria-pressed={computer}
              aria-label="Bot's computer"
              title="Bot's computer"
              onClick={() => (computer ? closeComputer() : openComputer())}
            >
              <Icon name="computer" />
            </button>
          </div>
        </header>
        {info.readOnly && (
          <p className="note am">
            You are reading someone else's conversation with {bot.name} as an admin. They can't see that you opened it;
            it is in the activity log.
          </p>
        )}
        {info.shared && (
          <p className="note" data-testid="shared-conversation">
            Shared conversation: everyone who can use {bot.name} sees these messages.
          </p>
        )}

        <CallSlot botId={bot.id} />
        <div className="msgs bp-msgs" aria-live="polite" ref={msgBox}>
          {blocks.map((b) =>
            b.kind === "msg" ? (
              renderMsg(b.m)
            ) : (
              <CallCard
                key={`call-${b.id}`}
                botId={bot.id}
                botName={bot.name}
                call={calls.find((c) => c.id === b.id)}
                msgs={b.msgs}
                canAct={!info.readOnly}
                render={renderMsg}
                onChanged={loadCalls}
              />
            ),
          )}
          {!loaded && !msgs.length && !err && (
            <p className="note bp-loading" role="status">
              Loading the conversation…
            </p>
          )}
          {loaded && !msgs.length && (
            <div className="bp-empty">
              <BotAvatarIcon bot={bot} size={56} />
              <p>
                <b>{bot.name}</b>
              </p>
              <p className="note">{bot.instructions.slice(0, 220)}</p>
              <p className="note">Only you can see this conversation.</p>
            </div>
          )}
        </div>
        {info.readOnly && jump}
        {!info.readOnly && <SelectReplyButton pending={selecting.pending} onQuote={takeQuote} />}
        <ReplyingTo m={replyTo} onCancel={() => setReplyTo(null)} />
        <QuoteBar quote={quote} you={myName} onCancel={() => setQuote(null)} />
        {err && <p className="err">{err}</p>}
        {hint && (
          <p className="note am" role="status">
            {hint}
          </p>
        )}
        {!info.readOnly && (
          <div className="bp-composer">
            {jump}
            {files.length > 0 && (
              <div className="bp-attached">
                {files.map((f) => (
                  <span key={f.id} className="bp-file">
                    <Icon name="file" size={14} /> {f.filename}
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label={`Remove ${f.filename}`}
                      onClick={() => setFiles(files.filter((x) => x.id !== f.id))}
                    >
                      ✕
                    </button>
                  </span>
                ))}
              </div>
            )}
            <div className="bp-bar">
              <div className="bp-plus-wrap">
                <button
                  type="button"
                  className="bp-round"
                  aria-label="Add"
                  title="Attach files or teach a task"
                  aria-haspopup="menu"
                  aria-expanded={plus || attach}
                  onClick={() => {
                    setAttach(false);
                    setPlus(!plus);
                  }}
                >
                  <Plus size={18} aria-hidden="true" />
                </button>
                {plus && (
                  <PlusMenu
                    onAttach={() => {
                      setPlus(false);
                      setAttach(true);
                    }}
                    onTeach={
                      me?.admin
                        ? () => {
                            setPlus(false);
                            setTeach(true);
                          }
                        : undefined
                    }
                    onClose={() => setPlus(false)}
                  />
                )}
                {attach && (
                  <AttachMenu
                    onPick={(d) => {
                      setAttach(false);
                      if (!files.some((f) => f.id === d.id)) setFiles([...files, d].slice(0, 5));
                    }}
                    onClose={() => setAttach(false)}
                    onError={setErr}
                  />
                )}
              </div>
              <textarea
                ref={composer}
                aria-label={`Message ${bot.name}`}
                rows={1}
                value={text}
                placeholder={`Message ${bot.name}`}
                onChange={(e) => {
                  setText(e.target.value);
                  const t = e.currentTarget;
                  t.style.height = "auto";
                  t.style.height = `${Math.min(t.scrollHeight, 240)}px`;
                }}
                onKeyDown={(e) => {
                  if (e.key !== "Enter") return;
                  // Settings > General > "Send message with ⌘↵": then Enter makes a new line.
                  const mod = document.documentElement.dataset.send === "mod";
                  if (mod ? e.metaKey || e.ctrlKey : !e.shiftKey) {
                    e.preventDefault();
                    submit();
                  }
                }}
              />
              <div className={`bp-tools-r ${text.trim() ? "typing" : ""}`}>
                {composerExtras?.({
                  info,
                  setText: (f) => setText(f),
                  send,
                  voice: info.prefs.voice ?? null,
                  msgs,
                  setErr,
                })}
                {text.trim() && (
                  <button type="button" className="bp-send" onClick={submit} aria-label="Send" title="Send">
                    <ArrowUp size={17} aria-hidden="true" />
                  </button>
                )}
              </div>
            </div>
          </div>
        )}
      </div>

      {panelOpen && (
        <>
          {narrow && (
            <button
              type="button"
              className="bp-backdrop"
              aria-label="Close panel"
              tabIndex={-1}
              onClick={() => setPanel(false)}
            />
          )}
          <BotPanel
            bot={bot}
            canEdit={info.canEdit}
            voice={info.prefs.voice ?? null}
            speed={info.prefs.speed ?? 1}
            language={info.prefs.language}
            onVoice={setVoice}
            onOpenComputer={openComputer}
            onSuggest={(t) => setText(t)}
            onClose={() => setPanel(false)}
            readOnly={info.readOnly}
            library={library ? library(bot, info) : <p className="note">Nothing here yet.</p>}
          />
        </>
      )}

      {computer && <ComputerPanel botId={bot.id} botName={bot.name} onClose={closeComputer} />}
      {teach && <TeachModal botId={bot.id} botName={bot.name} onClose={() => setTeach(false)} />}
      {share && (
        <ShareDialog
          botId={bot.id}
          botName={bot.name}
          answers={answers}
          initial={share === "pick" ? (answers.at(-1) ?? null) : share}
          onClose={() => setShare(null)}
        />
      )}
      {info.canEdit && info.others.length > 0 && !info.readOnly && (
        <details className="bp-others">
          <summary className="note">Other people's conversations with {bot.name}</summary>
          {info.others.map((o) => (
            <Link key={o.userId} href={`/ask/bots/dm/${bot.id}?user=${o.userId}`} className="ci">
              {o.email}
            </Link>
          ))}
        </details>
      )}
    </div>
  );
}

/** The composer's "+" menu (Grok Bot, 34): Attach files, and for admins Teach a task. Opens upward. */
function PlusMenu({ onAttach, onTeach, onClose }: { onAttach: () => void; onTeach?: () => void; onClose: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    box.current?.querySelector("button")?.focus();
    const down = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) onClose();
    };
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("mousedown", down);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("mousedown", down);
      document.removeEventListener("keydown", key);
    };
  }, [onClose]);
  return (
    <div className="bp-plusmenu" role="menu" ref={box}>
      <button type="button" role="menuitem" onClick={onAttach}>
        <Paperclip size={16} aria-hidden="true" /> Attach files
      </button>
      {onTeach && (
        <button type="button" role="menuitem" onClick={onTeach}>
          <CircleDot size={16} aria-hidden="true" className="bp-rec-dot" /> Teach a task
        </button>
      )}
    </div>
  );
}

/** Attach files: pick a workspace document, or upload a file (it joins the workspace documents, then is attached). */
function AttachMenu({
  onPick,
  onClose,
  onError,
}: {
  onPick: (d: Doc) => void;
  onClose: () => void;
  onError: (e: string) => void;
}) {
  const [docs, setDocs] = useState<Doc[] | null>(null);
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    api<{ documents: Doc[] }>("/api/documents")
      .then((r) => setDocs(r.documents))
      .catch((e) => onError(e.message));
  }, [onError]);
  async function upload(f: File) {
    setBusy(true);
    try {
      const fd = new FormData();
      fd.set("file", f);
      const r = await api<{ document: Doc }>("/api/documents", { method: "POST", body: fd });
      onPick(r.document);
    } catch (e) {
      onError((e as Error).message);
    }
    setBusy(false);
  }
  const shown = (docs ?? []).filter((d) => d.filename.toLowerCase().includes(q.toLowerCase())).slice(0, 8);
  return (
    <div className="bp-menu" role="dialog" aria-label="Attach a document">
      <input
        aria-label="Find a document"
        placeholder="Find a document"
        value={q}
        onChange={(e) => setQ(e.target.value)}
      />
      <ul>
        {shown.map((d) => (
          <li key={d.id}>
            <button type="button" className="ci" onClick={() => onPick(d)}>
              {d.filename}
            </button>
          </li>
        ))}
        {docs && !shown.length && <li className="note">No documents match.</li>}
      </ul>
      <div className="row" style={{ gap: 6 }}>
        <button type="button" className="btn g small" disabled={busy} onClick={() => input.current?.click()}>
          {busy ? "Uploading…" : "Upload a file"}
        </button>
        <button type="button" className="btn g small" onClick={onClose}>
          Close
        </button>
      </div>
      <input
        ref={input}
        type="file"
        hidden
        tabIndex={-1}
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) upload(f);
          e.target.value = "";
        }}
      />
    </div>
  );
}

/** Share one of the bot's answers in a chat room (posted as my message; the conversation itself stays private). */
function ShareDialog({
  botId,
  botName,
  answers,
  initial,
  onClose,
}: {
  botId: string;
  botName: string;
  answers: Msg[];
  initial: Msg | null;
  onClose: () => void;
}) {
  const [rooms, setRooms] = useState<{ slug: string; title: string }[]>([]);
  const [room, setRoom] = useState("general");
  const [pick, setPick] = useState(initial?.id ?? answers.at(-1)?.id ?? "");
  const [done, setDone] = useState<string | null>(null);
  const [err, setErr] = useState("");
  useEffect(() => {
    api("/api/bots/rooms")
      .then((r) => setRooms(r.rooms))
      .catch((e) => setErr(e.message));
  }, []);
  async function go() {
    setErr("");
    try {
      const r = await api(`/api/bots/${botId}/share`, { method: "POST", json: { messageId: pick, room } });
      setDone(r.room);
    } catch (e) {
      setErr((e as Error).message);
    }
  }
  const chosen = answers.find((a) => a.id === pick);
  return (
    <div className="bp-modal-bg">
      <button type="button" className="bp-scrim" aria-label="Close" tabIndex={-1} onClick={onClose} />
      <div className="bp-modal small" role="dialog" aria-modal="true" aria-label="Share an answer">
        <div className="bp-modal-head">
          <h3 style={{ margin: 0 }}>Share {botName}'s answer</h3>
          <button type="button" className="icon-btn bp-x" aria-label="Close" onClick={onClose}>
            ✕
          </button>
        </div>
        <p className="note">
          The answer is posted in the room as your message, for the people in that room. The rest of this conversation
          stays private.
        </p>
        <label htmlFor="share-answer">Answer</label>
        <select id="share-answer" value={pick} onChange={(e) => setPick(e.target.value)}>
          {answers.map((a) => (
            <option key={a.id} value={a.id}>
              {time(a.createdAt)} · {a.body.replace(/\s+/g, " ").slice(0, 70)}
            </option>
          ))}
        </select>
        {chosen && <blockquote className="bp-quote">{chosen.body.slice(0, 400)}</blockquote>}
        <label htmlFor="share-room">Room</label>
        <select id="share-room" value={room} onChange={(e) => setRoom(e.target.value)}>
          {rooms.map((r) => (
            <option key={r.slug} value={r.slug}>
              # {r.title}
            </option>
          ))}
        </select>
        {err && <p className="err">{err}</p>}
        <div className="row" style={{ gap: 8, marginTop: 12 }}>
          {done ? (
            <Link className="btn" href={`/ask/bots/room/${done}`}>
              Open #{done}
            </Link>
          ) : (
            <button type="button" className="btn" disabled={!pick || !room} onClick={go}>
              Share
            </button>
          )}
          <button type="button" className="btn g" onClick={onClose}>
            {done ? "Done" : "Cancel"}
          </button>
        </div>
      </div>
    </div>
  );
}

/** Under a first-week check-in (packages/bots/src/checkins.ts): "Stop check-ins", and back on if clicked by mistake. */
export function StopCheckins({ routineId }: { routineId: string }) {
  const [on, setOn] = useState(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  async function set(next: boolean) {
    setBusy(true);
    setErr("");
    try {
      await api(`/api/bots/routines/${routineId}/checkins`, { method: "POST", json: { on: next } });
      setOn(next);
    } catch (e) {
      setErr((e as Error).message);
    }
    setBusy(false);
  }
  return (
    <p className="note bp-checkin" data-testid="checkin">
      {on ? "First-week check-in · " : "Check-ins stopped · "}
      <button type="button" className="linkish" disabled={busy} onClick={() => set(!on)}>
        {on ? "Stop check-ins" : "Turn them back on"}
      </button>
      {err && <span className="err"> {err}</span>}
    </p>
  );
}

/** A computer task's status line (room_messages.attachments kind "status"): never an answer. */
function isStatusLine(m: { attachments: Msg["attachments"] }): boolean {
  return !!m.attachments?.some((f) => f.type === "computer" && f.kind === "status");
}
