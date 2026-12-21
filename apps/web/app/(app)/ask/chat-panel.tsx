"use client";
import { ArrowUp, Check, ChevronDown, Copy, Globe, MoreHorizontal, Plus, RotateCcw, Square, X } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { AnswerMarkdown, sourceLocation } from "@/lib/answer-markdown";
import { CheckNote, type CheckView } from "@/lib/check-note";
import { api, plural, postSse } from "@/lib/client";
import { askConfirm, askText } from "@/lib/in-page-dialog";
import { TrialDataWarning, WhereItRuns } from "@/lib/mode-context";
import { modelLabel } from "@/lib/privacy";
import { announceChats } from "../ask-rail";
import { ChatList } from "./chat-list";

interface Citation {
  n: number;
  documentId: string;
  filename: string;
  page: number | null;
  snippet: string;
  deleted?: boolean;
  /** A web page (web answers and research reports). */
  url?: string;
}
interface Step {
  kind: string;
  text: string;
  url?: string;
}
interface Msg {
  id: string;
  role: string;
  content: string;
  citations: Citation[];
  answerKind?: string | null;
  /** Memories put into the prompt for this answer (yours only; deleted ones are left out). */
  memories?: { id: string; text: string }[];
  /** The answer is still arriving. */
  streaming?: boolean;
  /** The model that wrote it, and "Answered by the backup model ..." when the main one failed. */
  model?: string | null;
  fallbackNote?: string | null;
  /** The checker model's review (shown under the answer); checking = it is running now. */
  check?: CheckView | null;
  checking?: boolean;
}
interface ModelOpt {
  id: string;
  label: string;
}
interface ChatRow {
  id: string;
  title: string;
  mode: string;
  updatedAt?: string | null;
}
type Mode = "documents" | "general" | "documents_first" | "code";
const IMPORTED_LABEL: Record<string, string> = {
  chatgpt: "ChatGPT",
  claude: "Claude",
  grok: "Grok",
  grok_bot: "Grok Bot",
};
const MODES: { key: Mode; label: string; hint: string }[] = [
  { key: "documents", label: "Documents", hint: "Answers only from your workspace's documents, with sources." },
  { key: "general", label: "General", hint: "Chat with the model. Your documents are not used." },
  {
    key: "documents_first",
    label: "Documents first",
    hint: "Answers from your documents when they cover it, otherwise a general answer.",
  },
];

/** The API's refusal ("not in the documents", as the model is told to say), shown as a sentence. */
const REFUSAL = /^not in the documents[.!]?$/i;

/**
 * One chat screen: the Chat tab (Documents / General / Documents first) or the Code tab (coding chat). Each keeps
 * its own chat list: code chats show only under Code. Chats can be renamed and deleted from the list.
 */
export function ChatPanel(p: {
  kind: "chat" | "code";
  initialChat?: string;
  /** Read on the server with the page (lib/server/ask-initial.ts), so the controls are there from the first paint. */
  initial?: { allowGeneral: boolean; webAvail: boolean; createOn?: boolean; models: ModelOpt[] } | null;
  children?: React.ReactNode;
}) {
  const code = p.kind === "code";
  const [chats, setChats] = useState<ChatRow[]>([]);
  const [chatId, setChatId] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode>(code ? "code" : "documents");
  const [readOnly, setReadOnly] = useState(false);
  /** An imported chat (Import from ChatGPT, Claude or Grok): where it came from and when. */
  const [imported, setImported] = useState<{ from: string; at: string | null } | null>(null);
  const [allowGeneral, setAllowGeneral] = useState<boolean | null>(p.initial?.allowGeneral ?? null);
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [listOpen, setListOpen] = useState(false);
  /** Web search is set up and allowed here (Settings), and the person's choices for the next question. */
  const [webAvail, setWebAvail] = useState(p.initial?.webAvail ?? false);
  /** Create runs on this install: only then are "Make a carousel from this · a short video" offered under answers. */
  const [createOn, setCreateOn] = useState(p.initial?.createOn ?? false);
  const [web, setWeb] = useState(false);
  const [research, setResearch] = useState(false);
  const [steps, setSteps] = useState<Step[]>([]);
  /** The model picker: the models this use allows; "" = the workspace's default for the next message. */
  const [models, setModels] = useState<ModelOpt[]>(p.initial?.models ?? []);
  const [pick, setPick] = useState("");
  const stopper = useRef<AbortController | null>(null);
  const end = useRef<HTMLDivElement>(null);

  const loadChats = useCallback(async () => {
    const all: ChatRow[] = (await api("/api/chats")).chats;
    setChats(all.filter((c) => (c.mode === "code") === code));
  }, [code]);
  // The Ask sidebar lists the chats (Chat only; Code keeps its own list): tell it which one is open, and keep the
  // address on that chat so a reload or a shared link opens it.
  useEffect(() => {
    if (code) return;
    announceChats(chatId);
    const url = new URL(window.location.href);
    if (chatId && url.searchParams.get("chat") !== chatId) {
      url.searchParams.set("chat", chatId);
      url.searchParams.delete("new");
      window.history.replaceState(window.history.state, "", url);
    }
  }, [chatId, code]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: opens the linked chat once
  useEffect(() => {
    if (p.initialChat) open(p.initialChat);
  }, [p.initialChat]);
  const hasInitial = !!p.initial;
  useEffect(() => {
    loadChats().catch((e) => setErr(e.message));
    if (hasInitial) return; // the page read them on the server
    api("/api/me")
      .then((me) => {
        setAllowGeneral(me.allowGeneralChat === true);
        setWebAvail(me.webSearch?.allowed === true && me.webSearch?.available === true);
        setCreateOn(me.createAvailable === true);
      })
      .catch(() => {});
    api(`/api/models?use=${code ? "code" : "ask"}`)
      .then((r) => setModels(r.options ?? []))
      .catch(() => setModels([]));
  }, [loadChats, code, hasInitial]);
  useEffect(() => {
    // A block body on purpose: Chrome's scrollIntoView now returns a Promise, and an arrow that returned it
    // would hand React a non-function "cleanup", which crashed the page after the first answer.
    if (msgs.length > 0) end.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }, [msgs]);

  /** A citation chip in the answer opens its source below and scrolls to it. */
  function showSource(msgId: string, n: number) {
    const el = document.getElementById(`cite-${msgId}-${n}`);
    if (!(el instanceof HTMLDetailsElement)) return;
    el.open = true;
    el.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  function newChat() {
    setChatId(null);
    setMsgs([]);
    setMode(code ? "code" : "documents");
    setReadOnly(false);
    setImported(null);
    setErr("");
    setListOpen(false);
  }

  async function open(id: string) {
    setChatId(id);
    setErr("");
    setListOpen(false);
    try {
      const r = await api(`/api/chats/${id}`);
      setMsgs(r.messages);
      setMode((r.chat.mode as Mode) ?? "documents");
      setReadOnly(r.chat.readOnly === true);
      setImported(r.chat.importedFrom ? { from: r.chat.importedFrom, at: r.chat.importedAt ?? null } : null);
    } catch (e) {
      setErr((e as Error).message);
    }
  }

  async function rename(id: string, title: string) {
    try {
      await api(`/api/chats/${id}`, { method: "PATCH", json: { title } });
      setChats((cur) => cur.map((c) => (c.id === id ? { ...c, title } : c)));
      await loadChats();
    } catch (x) {
      setErr((x as Error).message);
    }
  }

  async function remove(c: ChatRow) {
    if (
      !(await askConfirm({
        title: "Delete this chat?",
        message: `"${c.title}" and its questions and answers are removed for good.`,
        confirmLabel: "Delete",
        danger: true,
      }))
    )
      return;
    try {
      await api(`/api/chats/${c.id}`, { method: "DELETE" });
      if (c.id === chatId) newChat();
      await loadChats();
    } catch (x) {
      setErr((x as Error).message);
    }
  }

  /**
   * Undo the last exchange: the question and answer (and memories proposed from it) are removed; the question goes
   * back in the box. With `model`, it is asked again at once with that model ("Retry with ...").
   */
  async function undo(model?: string) {
    if (!chatId || busy) return;
    setErr("");
    try {
      const r = await api(`/api/chats/${chatId}/last`, { method: "DELETE" });
      setMsgs((m) => {
        const lastUser = m.map((x) => x.role).lastIndexOf("user");
        return lastUser >= 0 ? m.slice(0, lastUser) : m;
      });
      if (model !== undefined) await send(undefined, { question: r.question, model });
      else setQ(r.question);
    } catch (x) {
      setErr((x as Error).message);
    }
  }

  async function send(e?: React.FormEvent, again?: { question: string; model: string }) {
    e?.preventDefault();
    const question = again?.question ?? q;
    if (!question.trim() || busy) return;
    const model = again ? again.model : pick;
    setQ("");
    setBusy(true);
    setErr("");
    setMsgs((m) => [...m, { id: `tmp-${Date.now()}`, role: "user", content: question, citations: [] }]);
    // The answer streams in as the model writes it, then is swapped for the saved message (with its sources).
    const live = `live-${Date.now()}`;
    setMsgs((m) => [...m, { id: live, role: "assistant", content: "", citations: [], streaming: true }]);
    const setLive = (f: (text: string) => string) =>
      setMsgs((m) => m.map((x) => (x.id === live ? { ...x, content: f(x.content) } : x)));
    const useWeb = !code && webAvail && (web || research);
    setSteps([]);
    const ctl = new AbortController();
    stopper.current = ctl;
    try {
      let failed: { error: string } | null = null;
      await postSse(
        "/api/ask",
        {
          question,
          chatId,
          mode,
          stream: true,
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          ...(model ? { model } : {}),
          ...(useWeb ? { web: web && !research, research } : {}),
        },
        (event, data) => {
          if (event === "delta") setLive((t) => t + String(data.text ?? ""));
          else if (event === "reset") setLive(() => "");
          else if (event === "step") setSteps((s) => [...s, data as Step]);
          else if (event === "done") {
            setChatId(data.chatId);
            setMsgs((m) => m.map((x) => (x.id === live ? data.message : x)));
          } else if (event === "checking") {
            setMsgs((m) => m.map((x) => (x.id === data.messageId ? { ...x, checking: true } : x)));
          } else if (event === "check") {
            setMsgs((m) =>
              m.map((x) => (x.id === data.messageId ? { ...x, checking: false, check: data.check ?? null } : x)),
            );
          } else if (event === "error") failed = data;
        },
        { signal: ctl.signal },
      );
      if (failed) throw new Error((failed as { error: string }).error);
      loadChats();
      if (!code) announceChats(undefined);
    } catch (x) {
      setMsgs((m) => m.filter((y) => y.id !== live));
      setErr(ctl.signal.aborted ? "Stopped. Nothing was saved." : (x as Error).message);
      setQ(question);
    } finally {
      stopper.current = null;
      setSteps([]);
      setBusy(false);
    }
  }

  const codeOff = code && allowGeneral === false;
  const lastAnswerId = [...msgs].reverse().find((m) => m.role === "assistant")?.id;
  const current = chats.find((c) => c.id === chatId);
  const modeLabel = MODES.find((x) => x.key === mode)?.label ?? "";
  const pickLabel = pick ? modelLabel(pick) : "Default";
  const empty = msgs.length === 0 && !busy;

  async function copyText(text: string) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      setErr("Couldn't copy");
    }
  }
  function toCreate(m: Msg, template: string) {
    try {
      sessionStorage.setItem("iz-create-from-chat", m.content.slice(0, 3600));
    } catch {}
    window.location.href = `/ask/create?template=${template}&from=chat`;
  }
  async function publish(m: Msg) {
    try {
      const r = await api("/api/pages", { method: "POST", json: { messageId: m.id } });
      window.location.href = `/pages/${r.id}`;
    } catch (x) {
      setErr((x as Error).message);
    }
  }
  async function build(m: Msg) {
    const want = await askText({
      title: "Build a page from this answer",
      message: "What kind of page? (e.g. a dashboard of these numbers, a checklist, a calculator)",
      value: "A clean one-page dashboard of this answer",
      confirmLabel: "Build it",
    });
    if (!want) return;
    try {
      const r = await api("/api/pages", {
        method: "POST",
        json: { build: { request: want, data: { answer: m.content.slice(0, 100_000) } } },
      });
      window.location.href = `/pages/${r.id}`;
    } catch (x) {
      setErr((x as Error).message);
    }
  }

  const conversation = (
    <>
      {empty && !code && (
        <div className="ac-hello">
          <h1>What can I help with?</h1>
          <p className="note">
            {MODES.find((x) => x.key === mode)?.hint}
            {chatId && allowGeneral && !readOnly ? " A change applies from your next question." : ""}
          </p>
        </div>
      )}
      {empty && code && (
        <div className="ac-hello">
          <h1>Code chat</h1>
          <p className="note">
            Paste code and ask to write, explain, review or fix it. Code blocks have a Copy button.
          </p>
        </div>
      )}
      <div className="msgs">
        {msgs
          .filter((m) => !(m.streaming && !m.content))
          .map((m) => {
            const done = m.role === "assistant" && !m.streaming && !m.id.startsWith("live-");
            const kindLine =
              m.answerKind === "general" || m.answerKind === "general_fallback"
                ? "General answer, not from your documents"
                : m.answerKind === "web"
                  ? "From web pages, not your documents. Check the sources."
                  : m.answerKind === "research"
                    ? "Research report from web pages, not your documents. Check the sources."
                    : "";
            const meta = [kindLine, m.model ? `Answered by ${modelLabel(m.model)}` : ""].filter(Boolean).join(" · ");
            return (
              <div key={m.id} className={`msg ${m.role}`}>
                {m.role !== "assistant" ? (
                  code ? (
                    <pre className="user-code">{m.content}</pre>
                  ) : (
                    m.content
                  )
                ) : !m.streaming && REFUSAL.test(m.content.trim()) ? (
                  "That isn't in your workspace's documents, so there is no answer with a source to show."
                ) : (
                  <>
                    {m.answerKind === "general_fallback" && (
                      <p className="fallback-line">Nothing in your documents covers this. General answer:</p>
                    )}
                    <AnswerMarkdown
                      text={m.content}
                      citations={(m.citations ?? []).map((c) => c.n)}
                      onCite={(n) => showSource(m.id, n)}
                      streaming={m.streaming}
                    />
                  </>
                )}
                {m.role === "assistant" && m.fallbackNote && <p className="model-note">{m.fallbackNote}</p>}
                {m.role === "assistant" && <CheckNote check={m.check} checking={m.checking} />}
                {(m.memories?.length ?? 0) > 0 && (
                  <details className="memchip">
                    <summary>Used {m.memories?.length === 1 ? "1 memory" : `${m.memories?.length} memories`}</summary>
                    <ul>
                      {m.memories?.map((x) => (
                        <li key={x.id}>{x.text}</li>
                      ))}
                    </ul>
                    <Link href="/profile/memory">See, edit or delete your memories</Link>
                  </details>
                )}
                {m.citations?.length > 0 && (
                  <div className="cites">
                    {m.citations.map((c) => (
                      <details key={c.n} id={`cite-${m.id}-${c.n}`}>
                        <summary>
                          [{c.n}] {c.filename}
                          {c.url ? "" : c.deleted ? " · source deleted" : sourceLocation(c.filename, c.page)}
                        </summary>
                        {c.url ? (
                          <p className="note">
                            <a href={c.url} target="_blank" rel="noopener noreferrer nofollow">
                              {c.url}
                            </a>
                            <br />
                            {c.snippet}
                          </p>
                        ) : c.deleted || !c.snippet ? (
                          <p className="note">This document was deleted, so its text is no longer shown.</p>
                        ) : (
                          <blockquote>{c.snippet}</blockquote>
                        )}
                      </details>
                    ))}
                  </div>
                )}
                {done && (
                  <div className="ac-tools">
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label="Copy the answer"
                      title="Copy"
                      onClick={() => copyText(m.content)}
                    >
                      <Copy size={15} aria-hidden="true" />
                    </button>
                    {m.id === lastAnswerId && !readOnly && !busy && (
                      <Menu
                        label="Retry"
                        icon={<RotateCcw size={15} aria-hidden="true" />}
                        items={[
                          {
                            label: "Undo: put the question back in the box",
                            title: "Remove this question and answer (and memories saved from it)",
                            onPick: () => undo(),
                          },
                          ...(models.length > 1
                            ? models.map((o) => ({ label: `Retry with ${o.label}`, onPick: () => undo(o.id) }))
                            : []),
                        ]}
                      />
                    )}
                    {!code && (
                      <Menu
                        label="More actions"
                        icon={<MoreHorizontal size={15} aria-hidden="true" />}
                        items={[
                          {
                            label: "Publish as a page",
                            title: "Make this answer a page you can print and share",
                            onPick: () => publish(m),
                          },
                          {
                            label: "Build a page from this",
                            title: "Have the model build an interactive page (it runs sealed off, with no network)",
                            onPick: () => build(m),
                          },
                          ...(createOn && m.content.length > 200
                            ? [
                                { label: "Make a carousel from this", onPick: () => toCreate(m, "carousel") },
                                { label: "Make a short video from this", onPick: () => toCreate(m, "short-video") },
                              ]
                            : []),
                        ]}
                      />
                    )}
                    {meta && <span className="ac-meta">{meta}</span>}
                  </div>
                )}
              </div>
            );
          })}
        {busy && stopper.current && (web || research) && webAvail && !code && (
          <div className="msg assistant research-progress" aria-live="polite">
            <div className="row" style={{ justifyContent: "space-between" }}>
              <strong>{research ? "Researching" : "Searching the web"}</strong>
              <button type="button" className="btn g" onClick={() => stopper.current?.abort()}>
                Stop
              </button>
            </div>
            <ol>
              {steps.map((st, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: steps only grow; their order is their identity
                <li key={`${i}-${st.text}`} className={st.kind}>
                  {st.text}
                </li>
              ))}
            </ol>
            <p className="note">{plural(steps.filter((x) => x.kind === "read").length, "page")} read so far</p>
          </div>
        )}
        {busy && !msgs.some((m) => m.streaming && m.content) && !(webAvail && !code && (web || research)) && (
          <div className="msg assistant note">
            {code ? "Writing…" : mode === "general" ? "Thinking…" : "Searching your documents…"}
          </div>
        )}
        <div ref={end} />
      </div>
      {err && <p className="err">{err}</p>}
      {codeOff ? (
        <p className="note">Your admin has turned off general chat, which includes the coding chat.</p>
      ) : imported ? (
        <p className="note" data-testid="imported-note">
          Imported from {IMPORTED_LABEL[imported.from] ?? "another assistant"}
          {imported.at ? ` on ${new Date(imported.at).toLocaleDateString()}` : ""}. Read-only: start a new chat to ask.
        </p>
      ) : readOnly ? (
        <p className="note">
          Your admin has turned off general chat, so this chat is read-only. Start a new chat to ask about your
          documents.
        </p>
      ) : null}
      <form className="ac-composer" onSubmit={send} hidden={readOnly || codeOff}>
        {!code && (
          <Menu
            label="Add and options"
            className="ac-plus"
            icon={<Plus size={18} aria-hidden="true" />}
            up
            items={[
              ...(allowGeneral
                ? MODES.map((x) => ({
                    label: x.label,
                    title: x.hint,
                    checked: mode === x.key,
                    group: "Answer from",
                    onPick: () => setMode(x.key),
                  }))
                : []),
              ...(webAvail
                ? [
                    {
                      label: "Web search",
                      title: "Search the web for this question and answer from the pages read, with links.",
                      checked: web,
                      group: "Tools",
                      keepOpen: true,
                      onPick: () => setWeb(!web),
                    },
                    {
                      label: "Deep research",
                      title: "Plans sub-questions, reads several pages and writes a report with sources.",
                      checked: research,
                      group: "Tools",
                      keepOpen: true,
                      onPick: () => setResearch(!research),
                    },
                  ]
                : []),
              { label: "Upload documents", group: "Files", onPick: () => (window.location.href = "/documents") },
            ]}
          />
        )}
        <div className="ac-input">
          {!code && (mode !== "documents" || web || research) && (
            <div className="ac-chips">
              {mode !== "documents" && <span className="ac-chip">{modeLabel}</span>}
              {web && (
                <button
                  type="button"
                  className="ac-chip"
                  aria-label="Turn off web search"
                  onClick={() => setWeb(false)}
                >
                  <Globe size={12} aria-hidden="true" /> Web <X size={12} aria-hidden="true" />
                </button>
              )}
              {research && (
                <button
                  type="button"
                  className="ac-chip"
                  aria-label="Turn off deep research"
                  onClick={() => setResearch(false)}
                >
                  Deep research <X size={12} aria-hidden="true" />
                </button>
              )}
            </div>
          )}
          <textarea
            id={code ? "code-question" : "ask-question"}
            name="question"
            aria-label={code ? "Message" : "Question"}
            placeholder={
              code
                ? "Paste code and say what you need. Ctrl+Enter or ⌘+Enter sends."
                : mode === "general"
                  ? "Ask anything"
                  : "Ask about your files"
            }
            rows={code ? 3 : 1}
            value={q}
            spellCheck={!code}
            className={code ? "code-input" : undefined}
            onChange={(e) => {
              setQ(e.target.value);
              const t = e.currentTarget;
              t.style.height = "auto";
              t.style.height = `${Math.min(t.scrollHeight, 280)}px`;
            }}
            onKeyDown={(e) => {
              if (code ? e.key === "Enter" && (e.metaKey || e.ctrlKey) : e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                send();
              }
            }}
          />
        </div>
        {models.length > 1 && (
          <Menu
            label={`Model: ${pickLabel}`}
            className="ac-model"
            text={pickLabel}
            icon={<ChevronDown size={13} aria-hidden="true" />}
            up
            note={
              <WhereItRuns
                work={code ? "code" : webAvail && (web || research) ? "web" : mode === "general" ? "general" : "ask"}
              />
            }
            items={[
              { label: "Default", checked: !pick, onPick: () => setPick("") },
              ...models.map((o) => ({ label: o.label, checked: pick === o.id, onPick: () => setPick(o.id) })),
            ]}
          />
        )}
        {busy && stopper.current ? (
          <button
            type="button"
            className="ac-send"
            aria-label="Stop"
            title="Stop"
            onClick={() => stopper.current?.abort()}
          >
            <Square size={14} aria-hidden="true" />
          </button>
        ) : (
          <button
            type="submit"
            className="ac-send"
            aria-label={code ? "Send" : "Ask"}
            title={code ? "Send" : "Ask"}
            disabled={busy || !q.trim()}
          >
            <ArrowUp size={18} aria-hidden="true" />
          </button>
        )}
      </form>
      <div className="ac-foot">
        <TrialDataWarning />
        {models.length <= 1 && (
          <WhereItRuns
            work={code ? "code" : webAvail && (web || research) ? "web" : mode === "general" ? "general" : "ask"}
          />
        )}
      </div>
      {p.children}
    </>
  );

  if (code)
    return (
      <div className="chatwrap askchat codechat">
        <ChatList
          kind={p.kind}
          chats={chats}
          activeId={chatId}
          onOpen={open}
          onNew={newChat}
          onRename={rename}
          onDelete={remove}
          drawerOpen={listOpen}
          onDrawer={setListOpen}
        />
        <div className="chatmain ac-col">
          <div className="chats-open">
            <button
              type="button"
              className="btn g"
              aria-expanded={listOpen}
              aria-controls={`chatlist-${p.kind}`}
              onClick={() => setListOpen(true)}
            >
              Chats ({chats.length})
            </button>
            <button type="button" className="btn g" onClick={newChat}>
              + New
            </button>
          </div>
          {current && <h2 className="chat-title">{current.title}</h2>}
          {conversation}
        </div>
      </div>
    );
  return (
    <div className={`askchat ${empty ? "empty" : ""}`}>
      <header className="ac-head">{current && <span className="ac-title">{current.title}</span>}</header>
      <div className="ac-col">{conversation}</div>
    </div>
  );
}

interface MenuItem {
  label: string;
  title?: string;
  checked?: boolean;
  group?: string;
  /** Toggles stay open so several can be set at once. */
  keepOpen?: boolean;
  onPick: () => void;
}

/**
 * A small icon button that opens a menu (Retry, More, the composer's "+" and the model chip). Arrow keys move,
 * Escape and a click outside close it and focus returns to the button. No browser dialogs.
 */
function Menu(p: {
  label: string;
  icon: React.ReactNode;
  text?: string;
  items: MenuItem[];
  className?: string;
  /** Opens upwards (in the composer at the bottom of the screen). */
  up?: boolean;
  note?: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    box.current?.querySelector<HTMLElement>('[role^="menuitem"]')?.focus();
    const down = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!box.current?.contains(t) && !btn.current?.contains(t)) setOpen(false);
    };
    document.addEventListener("mousedown", down);
    return () => document.removeEventListener("mousedown", down);
  }, [open]);
  function onKey(e: React.KeyboardEvent) {
    const items = [...(box.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]') ?? [])];
    const i = items.indexOf(document.activeElement as HTMLElement);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const n = items.length;
      items[(i + (e.key === "ArrowDown" ? 1 : n - 1) + n) % n]?.focus();
    } else if (e.key === "Escape") {
      e.preventDefault();
      setOpen(false);
      btn.current?.focus();
    } else if (e.key === "Tab") setOpen(false);
  }
  function pickItem(it: MenuItem) {
    it.onPick();
    if (!it.keepOpen) {
      setOpen(false);
      btn.current?.focus();
    }
  }
  let lastGroup: string | undefined;
  return (
    <span className={`ac-menu ${p.className ?? ""}`}>
      <button
        ref={btn}
        type="button"
        className={p.text ? "ac-chipbtn" : "icon-btn"}
        aria-label={p.label}
        title={p.label}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {p.text && <span>{p.text}</span>}
        {p.icon}
      </button>
      {open && (
        <div ref={box} className={`ac-pop ${p.up ? "up" : ""}`} role="menu" aria-label={p.label} onKeyDown={onKey}>
          {p.items.map((it) => {
            const head = it.group && it.group !== lastGroup ? it.group : null;
            lastGroup = it.group;
            return (
              <span key={`${it.group ?? ""}-${it.label}`} className="ac-pop-row">
                {head && <span className="ac-pop-head">{head}</span>}
                {it.checked === undefined ? (
                  <button type="button" role="menuitem" title={it.title} onClick={() => pickItem(it)}>
                    <span className="ac-check" aria-hidden="true" />
                    {it.label}
                  </button>
                ) : (
                  <button
                    type="button"
                    role="menuitemcheckbox"
                    aria-checked={it.checked}
                    title={it.title}
                    onClick={() => pickItem(it)}
                  >
                    <span className="ac-check" aria-hidden="true">
                      {it.checked ? <Check size={14} /> : null}
                    </span>
                    {it.label}
                  </button>
                )}
              </span>
            );
          })}
          {p.note && <div className="ac-pop-note">{p.note}</div>}
        </div>
      )}
    </span>
  );
}
