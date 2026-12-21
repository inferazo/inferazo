"use client";
import { useEffect, useRef, useState } from "react";
import { api } from "@/lib/client";
import { askConfirm } from "@/lib/in-page-dialog";
import { Icon } from "./icons";

export type CallMeta = {
  id: string;
  title: string | null;
  startedAt: string;
  endedAt: string | null;
  seconds: number | null;
  turns: number;
  feedback: "up" | "down" | null;
};

type M = {
  id: string;
  callId?: string | null;
  authorType: string;
  authorName: string;
  body: string;
  state?: string | null;
};
export type Block<T extends M> = { kind: "msg"; m: T } | { kind: "call"; id: string; msgs: T[] };

/** A call's turns gathered into one block at the place of its first turn; everything else stays as it is. */
export function callBlocks<T extends M>(msgs: T[]): Block<T>[] {
  const out: Block<T>[] = [];
  const at = new Map<string, Extract<Block<T>, { kind: "call" }>>();
  for (const m of msgs) {
    if (!m.callId) {
      out.push({ kind: "msg", m });
      continue;
    }
    const b = at.get(m.callId);
    if (b) b.msgs.push(m);
    else {
      const nb = { kind: "call" as const, id: m.callId, msgs: [m] };
      at.set(m.callId, nb);
      out.push(nb);
    }
  }
  return out;
}

/** The follow-up after a call starts with a "Title: …" line that becomes the card's title; it is not shown. */
export function shownBody(m: { body: string; state?: string | null }): string {
  return m.state && /^\s*Title:/.test(m.body) ? m.body.replace(/^\s*Title:[^\n]*\n*/, "") : m.body;
}

/** 153 -> "02:33"; an hour or more -> "1:02:33". */
export function formatDuration(s: number): string {
  const t = Math.max(0, Math.round(s));
  const h = Math.floor(t / 3600);
  const mm = String(Math.floor((t % 3600) / 60)).padStart(2, "0");
  const ss = String(t % 60).padStart(2, "0");
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function transcriptText(call: CallMeta | undefined, botName: string, msgs: M[]): string {
  const head = [
    call?.title ?? `Voice call with ${botName}`,
    call ? `Started ${new Date(call.startedAt).toLocaleString()}` : "",
    call?.seconds !== null && call?.seconds !== undefined ? `Length ${formatDuration(call.seconds)}` : "",
  ].filter(Boolean);
  const lines = msgs
    .filter((m) => m.body.trim())
    .map((m) => `${m.authorType === "bot" ? botName : m.authorName}: ${m.body.trim()}`);
  return `${head.join("\n")}\n\n${lines.join("\n\n")}\n`;
}

/**
 * A voice call in the conversation: a header (title the bot wrote, length, thumbs, a menu, collapse) and the call's
 * turns as chat bubbles in a scrolling area that fades at its edges.
 */
export function CallCard<T extends M>({
  botId,
  botName,
  call,
  msgs,
  canAct,
  render,
  onChanged,
}: {
  botId: string;
  botName: string;
  call: CallMeta | undefined;
  msgs: T[];
  canAct: boolean;
  render: (m: T) => React.ReactNode;
  onChanged: () => Promise<void>;
}) {
  // Grok Bot (56): an ended call is one centred line (waveform, summary, length) and the bot's report under it; the
  // turns open from the line's arrow. A live call shows its turns.
  const [open, setOpen] = useState(!call?.endedAt);
  const [menu, setMenu] = useState(false);
  const [err, setErr] = useState("");
  const [note, setNote] = useState("");
  const menuRef = useRef<HTMLDivElement>(null);
  const id = msgs[0]?.callId ?? call?.id ?? "";

  useEffect(() => {
    if (!menu) return;
    const close = (e: MouseEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) setMenu(false);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [menu]);

  const live = !call?.endedAt;
  const title = call?.title ?? (live ? "Call in progress" : "Voice call");

  async function rate(f: "up" | "down") {
    setErr("");
    try {
      await api(`/api/bots/${botId}/dm/call/${id}`, {
        method: "PATCH",
        json: { feedback: call?.feedback === f ? null : f },
      });
      await onChanged();
    } catch (e) {
      setErr((e as Error).message);
    }
  }

  async function copyId() {
    setMenu(false);
    try {
      await navigator.clipboard.writeText(id);
      setNote("Call id copied");
    } catch {
      setNote(`Call id: ${id}`);
    }
  }

  function exportText() {
    setMenu(false);
    const blob = new Blob([transcriptText(call, botName, msgs)], { type: "text/plain" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `call-${id.slice(0, 8)}.txt`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  async function remove() {
    setMenu(false);
    if (
      !(await askConfirm({
        message: "Delete this call's transcript? The written follow-up stays.",
        confirmLabel: "Delete",
        danger: true,
      }))
    )
      return;
    try {
      await api(`/api/bots/${botId}/dm/call/${id}`, { method: "DELETE" });
      await onChanged();
    } catch (e) {
      setErr((e as Error).message);
    }
  }

  return (
    <section className={`call-card${open ? "" : " closed"}`} aria-label={`Voice call: ${title}`}>
      <header className="call-card-head">
        <span className="call-card-ic" aria-hidden="true">
          <Icon name="wave" size={16} />
        </span>
        <span className="call-card-title">
          <b>{title}</b>
          <span className="note">
            {live ? "Live" : call?.seconds !== null && call?.seconds !== undefined ? formatDuration(call.seconds) : ""}
          </span>
        </span>
        {canAct && !live && (
          <>
            <button
              type="button"
              className={`call-ib small${call?.feedback === "up" ? " on" : ""}`}
              aria-label="Good call"
              aria-pressed={call?.feedback === "up"}
              onClick={() => rate("up")}
            >
              <Icon name="up" size={15} />
            </button>
            <button
              type="button"
              className={`call-ib small${call?.feedback === "down" ? " on" : ""}`}
              aria-label="Bad call"
              aria-pressed={call?.feedback === "down"}
              onClick={() => rate("down")}
            >
              <Icon name="down" size={15} />
            </button>
          </>
        )}
        <div className="call-menu" ref={menuRef}>
          <button
            type="button"
            className="call-ib small"
            aria-label="More for this call"
            aria-expanded={menu}
            onClick={() => setMenu(!menu)}
          >
            <Icon name="more" size={16} />
          </button>
          {menu && (
            <div className="call-menu-list" role="menu">
              <button type="button" role="menuitem" onClick={copyId}>
                Copy call id
              </button>
              <button type="button" role="menuitem" onClick={exportText}>
                Export transcript
              </button>
              {canAct && !live && (
                <button type="button" role="menuitem" className="danger" onClick={remove}>
                  Delete transcript
                </button>
              )}
            </div>
          )}
        </div>
        <button
          type="button"
          className="call-ib small"
          aria-label={open ? "Collapse call" : "Expand call"}
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          <Icon name={open ? "chevUp" : "chevDown"} size={16} />
        </button>
      </header>
      {err && <p className="err">{err}</p>}
      {note && <p className="note">{note}</p>}
      {open ? (
        <div className="call-card-body">{msgs.map((m) => render(m))}</div>
      ) : (
        msgs.filter((m) => m.authorType === "bot" && m.state && /^\s*Title:/.test(m.body)).map((m) => render(m))
      )}
    </section>
  );
}
