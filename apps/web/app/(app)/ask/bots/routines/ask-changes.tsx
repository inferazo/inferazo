"use client";
import { useEffect, useRef, useState } from "react";
import { api } from "@/lib/client";

interface Diff {
  field: string;
  label: string;
  before: string;
  after: string;
}
interface Turn {
  role: "user" | "assistant";
  content: string;
  proposal?: { diff: Diff[]; patch: Record<string, unknown> } | null;
  state?: "accepted" | "dismissed";
}

/**
 * "Ask for changes": a chat with the routine's bot. It answers and proposes a change as a card (old → new for the
 * schedule, instructions, name, trigger or delivery); nothing changes until the person presses Accept.
 */
export function AskChanges(p: {
  routine: { id: string; name: string; botName: string };
  onClose: () => void;
  onAccepted: (msg: string) => void;
}) {
  const [turns, setTurns] = useState<Turn[]>([]);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const end = useRef<HTMLDivElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll to the end when a message is added
  useEffect(() => {
    end.current?.scrollIntoView?.({ block: "end" });
  }, [turns.length]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && p.onClose();
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [p.onClose]);

  async function send() {
    const t = text.trim();
    if (!t || busy) return;
    const next: Turn[] = [...turns, { role: "user", content: t }];
    setTurns(next);
    setText("");
    setBusy(true);
    setErr("");
    try {
      const r = await api(`/api/bots/routines/${p.routine.id}/propose`, {
        method: "POST",
        json: { messages: next.map(({ role, content }) => ({ role, content })) },
      });
      setTurns([...next, { role: "assistant", content: r.reply, proposal: r.proposal }]);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function accept(i: number) {
    const t = turns[i];
    if (!t?.proposal) return;
    setErr("");
    try {
      await api(`/api/bots/routines/${p.routine.id}`, { method: "PATCH", json: t.proposal.patch });
      setTurns(turns.map((x, j) => (j === i ? { ...x, state: "accepted" } : x)));
      p.onAccepted(`Changed "${p.routine.name}".`);
    } catch (e) {
      setErr((e as Error).message);
    }
  }

  return (
    <div className="rt-overlay" role="dialog" aria-modal="true" aria-label={`Ask ${p.routine.botName} for changes`}>
      <div className="rt-sheet narrow">
        <header>
          <h2>Ask {p.routine.botName} for changes</h2>
          <button type="button" className="btn g" onClick={p.onClose}>
            Close
          </button>
        </header>
        <p className="note">
          About "{p.routine.name}". Say what to change in plain words, e.g. "run it at 8 on weekdays instead" or "also
          list overdue items first". You see the change before anything is saved.
        </p>
        <div className="rt-chat" aria-live="polite">
          {turns.map((t, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: the chat only grows; a turn never moves
            <div key={i} className={`msg ${t.role === "user" ? "user" : "bot"}`}>
              {t.content}
              {t.proposal && (
                <div className="rt-diff" data-proposal>
                  <b>Proposed change</b>
                  {t.proposal.diff.map((d) => (
                    <div key={d.field} className="field">
                      <b>{d.label}</b>
                      <br />
                      <del>{d.before}</del>
                      <br />
                      <ins>{d.after}</ins>
                    </div>
                  ))}
                  {t.state === "accepted" ? (
                    <span className="pill ok">Accepted</span>
                  ) : t.state === "dismissed" ? (
                    <span className="pill">Not applied</span>
                  ) : (
                    <div className="row">
                      <button type="button" className="btn" onClick={() => accept(i)}>
                        Accept
                      </button>
                      <button
                        type="button"
                        className="btn g"
                        onClick={() => setTurns(turns.map((x, j) => (j === i ? { ...x, state: "dismissed" } : x)))}
                      >
                        No thanks
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          ))}
          {busy && <div className="msg bot note">{p.routine.botName} is thinking…</div>}
          <div ref={end} />
        </div>
        {err && <p className="err">{err}</p>}
        <div className="row">
          <textarea
            value={text}
            rows={2}
            style={{ flex: 1 }}
            placeholder="What should change?"
            aria-label="What should change?"
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                send();
              }
            }}
          />
          <button type="button" className="btn" disabled={busy || !text.trim()} onClick={send}>
            Send
          </button>
        </div>
      </div>
    </div>
  );
}
