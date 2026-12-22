"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "@/lib/client";
import { FormCard, type FormCardData } from "@/lib/form-card";
import { useMode } from "@/lib/mode-context";
import type { ComputerInfo } from "./bot-panel";
import { Icon } from "./icons";

interface Step {
  n: number;
  kind: string;
  summary: string;
  thought: string | null;
  url: string | null;
  thumb: string | null;
  isError: boolean;
}
interface Detail {
  id: string;
  status: string;
  active: boolean;
  task: string;
  needs: string | null;
  form?: FormCardData | null;
  /** The site the computer is on (for "Keep signed in" on Give back). */
  site: string | null;
  steps: Step[];
  approval: { id: string; tool: string; summary: string } | null;
  answer: string | null;
  error: string | null;
  recording: string | null;
}
type View = { url: string; interactive: boolean; runner: string };

export const COMPUTER_STATUS: Record<string, string> = {
  starting: "Connecting…",
  running: "Working",
  paused: "You have the mouse and keyboard",
  waiting_approval: "Waiting for your approval",
  waiting_person: "Needs you",
  stopping: "Stopping…",
  finishing: "Saving the recording…",
  done: "Finished",
  failed: "Did not finish",
  stopped: "Stopped",
  timeout: "Time ran out",
  max_steps: "Step limit reached",
};

/** True while this browser tab is shown; the screen and its polling pause when it is hidden. */
export function usePageVisible(): boolean {
  const [shown, setShown] = useState(true);
  useEffect(() => {
    const on = () => setShown(document.visibilityState !== "hidden");
    on();
    document.addEventListener("visibilitychange", on);
    return () => document.removeEventListener("visibilitychange", on);
  }, []);
  return shown;
}

/**
 * The bot's computer, inside the chat (Grok Bot style, 04-05): it takes the whole chat area (not a split): the live
 * screen (noVNC, view-only until an admin takes over) letterboxed in the canvas, an exit icon top right. Tasks come from the chat, so there is no task box
 * here. "Connecting…" until the screen is up; under it Grok Bot's pill "Watching | Take control" (taking control
 * pauses the bot, Watching gives it back); Stop and the last recording stay. While the browser tab is hidden nothing is polled or
 * streamed: "Screen paused while you're away".
 */
export function ComputerPanel({ botId, botName, onClose }: { botId: string; botName: string; onClose: () => void }) {
  const [info, setInfo] = useState<ComputerInfo | null>(null);
  const [cur, setCur] = useState<Detail | null>(null);
  const [view, setView] = useState<View | null>(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState("");
  const [keep, setKeep] = useState(false);
  const { mode } = useMode();
  const viewFor = useRef<string | null>(null);
  const visible = usePageVisible();

  const load = useCallback(async () => {
    const i = await api<ComputerInfo>(`/api/bots/${botId}/computer`);
    setInfo(i);
    if (i.session) {
      const d = await api<Detail>(`/api/computer-sessions/${i.session.id}`);
      setCur(d);
      if (d.active && d.status !== "starting" && viewFor.current !== d.id) {
        viewFor.current = d.id;
        setView(await api<View>(`/api/computer-sessions/${d.id}/view`, { method: "POST", json: {} }));
      }
      if (!d.active && viewFor.current === d.id) {
        viewFor.current = null;
        setView(null);
      }
    }
    if (!i.session?.active && i.computer?.status === "running" && viewFor.current !== i.computer.id) {
      viewFor.current = i.computer.id;
      setView(
        await api<View>(`/api/computers/${i.computer.id}/view`, { method: "POST", json: { interactive: false } }),
      );
    }
    return i;
  }, [botId]);

  useEffect(() => {
    // Away: stop polling and drop the stream; back: a fresh screen link (they last 10 minutes).
    if (!visible) {
      viewFor.current = null;
      setView(null);
      return;
    }
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      try {
        await load();
        if (!stop) setErr("");
      } catch (e) {
        if (!stop) setErr((e as Error).message);
      }
      if (!stop) timer = setTimeout(tick, 1500);
    };
    tick();
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [load, visible]);

  useEffect(() => {
    const esc = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || document.querySelector(".gm-dialog")) return;
      onClose();
    };
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, [onClose]);

  async function act(key: string, fn: () => Promise<unknown>) {
    setErr("");
    setBusy(key);
    try {
      await fn();
      await load();
    } catch (e) {
      setErr((e as Error).message);
    }
    setBusy("");
  }

  const live = cur?.active ? cur : null;
  const machine = !live && info?.computer?.status === "running" ? info.computer : null;
  const admin = info?.canControl === true;
  const thumb = [...(cur?.steps ?? [])].reverse().find((s) => s.thumb)?.thumb;
  const online = !!(live || machine);
  const controlling = live ? live.status === "paused" : !!view?.interactive;

  return (
    <section className="bp-computer full" aria-label={`${botName}'s computer`} data-testid="computer-panel">
      <div className="bp-computer-head">
        <div style={{ minWidth: 0 }}>
          <b>{botName}'s computer</b>
          <span className={`bp-state ${online ? "ok" : ""}`} data-state={online ? "on" : "off"}>
            {info
              ? live
                ? (COMPUTER_STATUS[live.status] ?? live.status)
                : machine
                  ? "Awake"
                  : info.runsHere
                    ? "Asleep"
                    : "Not available here"
              : "Loading…"}
          </span>
        </div>
        <div className="row" style={{ gap: 4, flexWrap: "nowrap" }}>
          {admin && online && (
            <button
              type="button"
              className="btn g small"
              disabled={busy !== ""}
              onClick={() =>
                act("stop", () =>
                  live
                    ? api(`/api/computer-sessions/${live.id}/stop`, { method: "POST" })
                    : api(`/api/computers/${machine!.id}/stop`, { method: "POST" }),
                )
              }
            >
              Stop
            </button>
          )}
          <button
            type="button"
            className="bp-round bp-exit"
            aria-label="Back to the conversation"
            title="Back to the conversation (Esc)"
            onClick={onClose}
          >
            <Icon name="shrink" />
          </button>
        </div>
      </div>
      {err && <p className="err">{err}</p>}
      <div className="bp-screen">
        {!visible ? (
          <div className="screen bp-paused" role="status">
            <p>Screen paused while you're away</p>
          </div>
        ) : online && view && view.runner !== "fake" ? (
          <iframe
            className="screen"
            title={`${botName}'s screen`}
            src={view.url}
            style={{ border: view.interactive ? "2px solid var(--am)" : undefined }}
          />
        ) : online ? (
          <div className="screen">
            {thumb ? (
              // biome-ignore lint/performance/noImgElement: a data: screenshot, not a static asset
              <img alt={`${botName}'s screen`} src={`data:image/jpeg;base64,${thumb}`} style={{ width: "100%" }} />
            ) : (
              <p>Connecting…</p>
            )}
          </div>
        ) : cur?.recording ? (
          // biome-ignore lint/a11y/useMediaCaption: a screen recording without speech
          <video className="screen" src={cur.recording} controls preload="metadata" />
        ) : (
          <div className="screen">
            <p>
              {!info
                ? "Loading…"
                : info.runsHere === false
                  ? "Agent computers don't run on this server."
                  : !info.computer && !info.session
                    ? `${botName} has no computer yet. An admin gives it one in ${botName}'s panel (Computer → Give it a computer).`
                    : `The computer is asleep. Ask ${botName} for something that needs a browser and it wakes up.`}
            </p>
          </div>
        )}
        {online && visible && (
          // Grok Bot's pill under the screen: Watching (the bot works) | Take control (you have the mouse and keyboard).
          <fieldset className="bp-pill" aria-label="Who has the computer">
            <button
              type="button"
              aria-pressed={!controlling}
              disabled={!admin || busy !== "" || !controlling}
              onClick={() =>
                act("back", async () => {
                  if (live) {
                    await api(`/api/computer-sessions/${live.id}/give-back`, {
                      method: "POST",
                      json: keep && live.site ? { keepSignedIn: live.site } : {},
                    });
                    setKeep(false);
                    setView(await api(`/api/computer-sessions/${live.id}/view`, { method: "POST", json: {} }));
                  } else if (machine) {
                    setView(
                      await api(`/api/computers/${machine.id}/view`, { method: "POST", json: { interactive: false } }),
                    );
                  }
                })
              }
            >
              <Icon name="eye" size={14} /> Watching
            </button>
            <button
              type="button"
              aria-pressed={controlling}
              disabled={
                !admin ||
                busy !== "" ||
                controlling ||
                live?.status === "starting" ||
                live?.status === "stopping" ||
                live?.status === "finishing"
              }
              title={admin ? "Take the mouse and keyboard; the bot waits" : "Only workspace admins can take control"}
              onClick={() =>
                act("take", async () =>
                  setView(
                    live
                      ? await api(`/api/computer-sessions/${live.id}/take-over`, { method: "POST" })
                      : await api(`/api/computers/${machine!.id}/view`, {
                          method: "POST",
                          json: { interactive: true },
                        }),
                  ),
                )
              }
            >
              <Icon name="hand" size={14} /> Take control
            </button>
          </fieldset>
        )}
        <p className="note" style={{ marginTop: 6 }}>
          {!visible
            ? ""
            : controlling
              ? "You have the mouse and keyboard; the bot waits until you switch back to Watching."
              : online
                ? ""
                : cur?.recording
                  ? "Recording of the last task."
                  : ""}
        </p>
      </div>
      {admin && controlling && live?.site && mode !== "saas" && (
        <label className="note row" style={{ gap: 6, alignItems: "center" }}>
          <input type="checkbox" checked={keep} onChange={(e) => setKeep(e.target.checked)} />
          When you switch back, keep {botName} signed in to {live.site}
        </label>
      )}
      {live && <p className="note bp-computer-task">{live.task}</p>}
      {cur?.needs && (
        <p className="am">
          <b>Needs you:</b> {cur.needs}
        </p>
      )}
      {cur?.form && <FormCard f={cur.form} compact />}
      {cur?.approval && (
        <div className="card approval bp-ask">
          <b className="am">Waiting for your OK:</b> {cur.approval.summary.replace(/^Waiting for your approval: /, "")}
          {admin && (
            <div className="row" style={{ gap: 6, marginTop: 6 }}>
              <button
                type="button"
                className="btn small"
                disabled={busy !== ""}
                onClick={() =>
                  act("approve", () =>
                    api(`/api/gateway/approvals/${cur.approval?.id}`, {
                      method: "POST",
                      json: { decision: "approve" },
                    }),
                  )
                }
              >
                Approve
              </button>
              <button
                type="button"
                className="btn g small"
                disabled={busy !== ""}
                onClick={() =>
                  act("reject", () =>
                    api(`/api/gateway/approvals/${cur.approval?.id}`, { method: "POST", json: { decision: "reject" } }),
                  )
                }
              >
                Deny
              </button>
            </div>
          )}
        </div>
      )}
      {(cur?.steps ?? []).length > 0 && (
        <details className="bp-steplog">
          <summary className="note">Steps ({cur?.steps.length})</summary>
          <ol>
            {[...(cur?.steps ?? [])].reverse().map((s) => (
              <li key={s.n} className={s.isError ? "rd" : ""}>
                <span className="note">{s.n}.</span> {s.summary}
                {s.url && <span className="bp-row-sub">{s.url}</span>}
              </li>
            ))}
          </ol>
        </details>
      )}
    </section>
  );
}
