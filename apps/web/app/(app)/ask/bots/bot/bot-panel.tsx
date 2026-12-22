"use client";
import { personTask } from "@inferazo/bots/computer-chat";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { openSettings } from "@/lib/ask-events";
import { friendlyWhen, type RoutineRow, routineRows } from "@/lib/bot-page";
import { api } from "@/lib/client";
import { BotAvatarIcon } from "./avatar";
import { Icon } from "./icons";
import { InboxTab } from "./inbox-tab";

export interface PanelBot {
  id: string;
  name: string;
  enabled: boolean;
  avatar: { color: string; glyph: string };
}

export interface ComputerInfo {
  runsHere: boolean;
  state: "off" | "waking" | "running" | "needs_you" | "queued";
  label: string;
  session: { id: string; status: string; task: string; active: boolean } | null;
  computer: { id: string; name: string; status: string; doing: string | null } | null;
  thumb: string | null;
  canControl: boolean;
}

/** A change to the bot's voice: either field may be left out. */
export type VoiceChange = { voice?: string | null; speed?: number; language?: string };

export interface Voices {
  available: boolean;
  metered: boolean;
  voices: { id: string; name: string; line?: string }[];
  model: string | null;
  why: string | null;
  /** The languages a call can be spoken in (what the speech-to-text model takes). */
  languages?: { id: string; label: string }[];
}

const STATE_TONE: Record<ComputerInfo["state"], string> = {
  off: "",
  waking: "am",
  running: "ok",
  needs_you: "am",
  queued: "am",
};

/**
 * The right-hand panel of a bot's page: its picture and name, then tabs. Activity: the bot's routines and
 * triggers (pause/resume), its computer and the voice its answers are read in. Library: what it made or used.
 * Inbox: mail to its own address and what it answered (inbox-tab.tsx).
 */
export function BotPanel({
  bot,
  canEdit,
  voice,
  speed,
  language,
  onVoice,
  onOpenComputer,
  onSuggest,
  onClose,
  library,
  readOnly,
}: {
  bot: PanelBot;
  canEdit: boolean;
  voice: string | null;
  speed?: number;
  language?: string;
  onVoice: (v: VoiceChange) => void;
  onOpenComputer: () => void;
  /** Put a starting text in the chat box (the "Create a routine" suggestion). */
  onSuggest?: (text: string) => void;
  onClose: () => void;
  library: ReactNode;
  readOnly?: boolean;
}) {
  const [tab, setTab] = useState<"activity" | "library" | "inbox">("activity");
  return (
    <aside className="bp-panel" aria-label={`${bot.name} details`}>
      <div className="bp-panel-bar">
        <button
          type="button"
          className="bp-round"
          aria-label={`${bot.name} settings`}
          title="Bot settings"
          onClick={() => openSettings("bot", bot.id)}
        >
          <Icon name="gear" />
        </button>
        <button type="button" className="bp-round bp-x" aria-label="Close panel" title="Close panel" onClick={onClose}>
          <Icon name="close" />
        </button>
      </div>
      <div className="bp-panel-top">
        <BotAvatarIcon bot={bot} size={70} />
        <b className="bp-panel-name">{bot.name}</b>
        {!bot.enabled && <div className="note">Switched off</div>}
      </div>
      {/* Grok Bot's segmented Activity | Library; Inbox (mail to the bot's own address) is ours, a third segment. */}
      <div className="bp-tabs" role="tablist" aria-label="Bot panel">
        {(["activity", "library", "inbox"] as const).map((t) => (
          <button
            key={t}
            type="button"
            role="tab"
            id={`bp-tab-${t}`}
            aria-selected={tab === t}
            aria-controls={`bp-tabpanel-${t}`}
            className={tab === t ? "on" : ""}
            onClick={() => setTab(t)}
          >
            {t === "activity" ? "Activity" : t === "library" ? "Library" : "Inbox"}
          </button>
        ))}
      </div>
      <div role="tabpanel" id={`bp-tabpanel-${tab}`} aria-labelledby={`bp-tab-${tab}`}>
        {tab === "activity" ? (
          <ActivityTab
            bot={bot}
            canEdit={canEdit}
            voice={voice}
            speed={speed}
            language={language}
            onVoice={onVoice}
            onOpenComputer={onOpenComputer}
            onSuggest={onSuggest}
            readOnly={readOnly}
          />
        ) : tab === "library" ? (
          library
        ) : (
          <InboxTab botId={bot.id} />
        )}
      </div>
    </aside>
  );
}

export function ActivityTab({
  bot,
  canEdit,
  voice,
  speed,
  language,
  onVoice,
  onOpenComputer,
  onSuggest,
  readOnly,
}: {
  bot: PanelBot;
  canEdit: boolean;
  voice: string | null;
  speed?: number;
  language?: string;
  onVoice: (v: VoiceChange) => void;
  onOpenComputer: () => void;
  onSuggest?: (text: string) => void;
  readOnly?: boolean;
}) {
  return (
    <>
      <Routines botId={bot.id} canEdit={canEdit} onSuggest={readOnly ? undefined : onSuggest} />
      <ComputerCard botId={bot.id} onOpen={onOpenComputer} />
      {!readOnly && (
        <VoicePicker
          bot={bot}
          canEdit={canEdit}
          voice={voice}
          speed={speed ?? 1}
          language={language}
          onVoice={onVoice}
        />
      )}
    </>
  );
}

type Routine = RoutineRow & { trigger: string; config?: unknown };

/** What the "Create a routine" suggestion puts in the chat box: Grok Bot makes routines from the chat too. */
export const ROUTINE_SUGGESTION = "Every weekday at 9:00, ";

const isCheckinRoutine = (r: { config?: unknown }) =>
  (r.config as { builtin?: unknown } | undefined)?.builtin === "checkins";

export function Routines({
  botId,
  canEdit,
  onSuggest,
}: {
  botId: string;
  canEdit: boolean;
  onSuggest?: (text: string) => void;
}) {
  const [all, setAll] = useState<Routine[] | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState("");
  const load = useCallback(async () => setAll((await api("/api/bots/routines")).routines), []);
  useEffect(() => {
    load().catch((e) => setErr(e.message));
  }, [load]);

  async function toggle(r: Routine) {
    setErr("");
    setBusy(r.id);
    // Show the change at once; the server's answer (or the error) settles it.
    setAll((cur) => cur?.map((x) => (x.id === r.id ? { ...x, enabled: !r.enabled } : x)) ?? cur);
    try {
      // First-week check-ins are their owner's to stop (packages/bots/src/checkins.ts), not only an admin's.
      if (isCheckinRoutine(r))
        await api(`/api/bots/routines/${r.id}/checkins`, { method: "POST", json: { on: !r.enabled } });
      else await api(`/api/bots/routines/${r.id}`, { method: "PATCH", json: { enabled: !r.enabled } });
      await load();
    } catch (e) {
      setAll((cur) => cur?.map((x) => (x.id === r.id ? { ...x, enabled: r.enabled } : x)) ?? cur);
      setErr((e as Error).message);
    }
    setBusy("");
  }

  const { rows, more, total, own } = routineRows(all ?? [], botId, expanded);
  const suggest = onSuggest ? (
    <div className="bp-suggest">
      <span className="bp-row-sub">Suggested</span>
      <button type="button" className="bp-suggest-btn" onClick={() => onSuggest(ROUTINE_SUGGESTION)}>
        <span aria-hidden="true">⏱</span> Create a routine
        <span className="bp-row-sub">Ask in the chat, e.g. "every weekday at 9:00, sum up new documents"</span>
      </button>
    </div>
  ) : null;
  return (
    <section className="bp-sec" aria-labelledby="bp-routines">
      <h4 id="bp-routines">Routines</h4>
      {err && <p className="err">{err}</p>}
      {all === null ? (
        <p className="note">{err ? "" : "Loading…"}</p>
      ) : total === 0 ? (
        (suggest ?? <p className="note">No routines or triggers yet. It answers when you write to it.</p>)
      ) : (
        <ul className="bp-list">
          {rows.map((r) => (
            <li key={r.id} className={`bp-routine ${r.enabled ? "" : "paused"}`}>
              <div style={{ minWidth: 0 }}>
                <span className="bp-row-name">{r.name}</span>
                <span className="bp-row-sub">
                  {r.enabled ? friendlyWhen(r.when) : r.finished ? "Finished" : `Paused · ${friendlyWhen(r.when)}`}
                </span>
              </div>
              <button
                type="button"
                role="switch"
                className="bp-switch"
                aria-checked={r.enabled}
                aria-label={`${r.name}: ${r.enabled ? "on" : "paused"}`}
                title={canEdit ? (r.enabled ? "Pause" : "Resume") : "Only admins can pause or resume routines"}
                disabled={(!canEdit && !isCheckinRoutine(r)) || busy !== ""}
                onClick={() => toggle(r)}
              >
                <span />
              </button>
            </li>
          ))}
        </ul>
      )}
      {more > 0 && (
        <button type="button" className="bp-more" onClick={() => setExpanded(!expanded)}>
          {expanded ? "Show less" : `Show ${more} more`}
        </button>
      )}
      {total > 0 && own === 0 && suggest}
    </section>
  );
}

export function ComputerCard({ botId, onOpen }: { botId: string; onOpen: () => void }) {
  const [c, setC] = useState<ComputerInfo | null>(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => setC(await api<ComputerInfo>(`/api/bots/${botId}/computer`)), [botId]);
  useEffect(() => {
    load().catch((e) => setErr(e.message));
    // Nothing is polled while the tab is hidden.
    const t = setInterval(() => {
      if (document.visibilityState !== "hidden") load().catch(() => {});
    }, 5000);
    return () => clearInterval(t);
  }, [load]);

  async function stop() {
    if (!c) return;
    setErr("");
    setBusy(true);
    try {
      if (c.session?.active) await api(`/api/computer-sessions/${c.session.id}/stop`, { method: "POST" });
      else if (c.computer) await api(`/api/computers/${c.computer.id}/stop`, { method: "POST" });
      await load();
    } catch (e) {
      setErr((e as Error).message);
    }
    setBusy(false);
  }

  if (!c) return <section className="bp-sec">{err ? <p className="err">{err}</p> : null}</section>;
  if (!c.runsHere) return null;
  if (!c.computer && !c.session) {
    // No computer yet: the bot is not offered the computer tool until it has one (route POST /api/bots/<id>/computer).
    const setUp = async () => {
      setErr("");
      setBusy(true);
      try {
        setC(await api<ComputerInfo>(`/api/bots/${botId}/computer`, { method: "POST" }));
      } catch (e) {
        setErr((e as Error).message);
      }
      setBusy(false);
    };
    return (
      <section className="bp-sec" aria-labelledby="bp-computer">
        <h4 id="bp-computer">Computer</h4>
        <p className="note">
          No computer yet. With one, this bot opens sites in its own browser when a task needs it, and you can watch.
        </p>
        {c.canControl && (
          <button type="button" className="btn g small" disabled={busy} onClick={setUp}>
            {busy ? "Setting up…" : "Give it a computer"}
          </button>
        )}
        {err && <p className="err">{err}</p>}
      </section>
    );
  }
  const on = c.state !== "off";
  return (
    <section className="bp-sec" aria-labelledby="bp-computer">
      <h4 id="bp-computer">Computer</h4>
      <div className="bp-comp">
        <button type="button" className="bp-comp-open" onClick={onOpen} aria-label="Open the bot's computer">
          <span className="bp-comp-body">
            <b>Bot's computer</b>
            <span className={`bp-state ${STATE_TONE[c.state]}`} data-state={c.state}>
              {c.state === "queued"
                ? c.label
                : c.state === "waking"
                  ? "Waking up…"
                  : on
                    ? c.state === "needs_you"
                      ? "Awake · needs you"
                      : "Awake"
                    : "Asleep"}
            </span>
            {c.session?.active && <span className="bp-row-sub">{personTask(c.session.task)}</span>}
          </span>
          <span className="bp-thumb">
            {c.thumb ? (
              // biome-ignore lint/performance/noImgElement: a data: screenshot, not a static asset
              <img alt="" src={`data:image/jpeg;base64,${c.thumb}`} />
            ) : (
              <span className={`bp-thumb-off ${on ? "on" : ""}`} aria-hidden="true">
                {on ? "" : "z"}
              </span>
            )}
          </span>
        </button>
        <div className="bp-comp-acts">
          <button type="button" className="btn g small" onClick={onOpen}>
            Show screen
          </button>
          {c.canControl && on && (
            <button type="button" className="btn g small" disabled={busy} onClick={stop}>
              Stop
            </button>
          )}
        </div>
      </div>
      {err && <p className="err">{err}</p>}
    </section>
  );
}

const SPEED_STEPS = [0.9, 1, 1.1];

/**
 * Activity's "Voice chat" row (Grok Bot, 02 and 06): a chip with the bot's voice opens a popover with a Speed slider
 * in the bot's colour, a two-column grid of voice cards (name, a short line, ▶ plays a sample) with the bot's mini
 * avatar on the chosen one, and the language footer. The voice is the bot's, so only admins change it; everyone can
 * listen to the samples.
 */
export function VoicePicker({
  bot,
  canEdit,
  voice,
  speed,
  language,
  onVoice,
}: {
  bot: PanelBot;
  canEdit: boolean;
  voice: string | null;
  speed: number;
  /** Mine (each person's): the language I speak in calls. */
  language?: string;
  onVoice: (v: VoiceChange) => void;
}) {
  const [v, setV] = useState<Voices | null>(null);
  const [open, setOpen] = useState(false);
  const [playing, setPlaying] = useState<string | null>(null);
  const audio = useRef<HTMLAudioElement | null>(null);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    api<Voices>("/api/bots/voices")
      .then(setV)
      .catch(() => setV({ available: false, metered: false, voices: [], model: null, why: "Not available" }));
  }, []);
  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      setOpen(false);
    };
    document.addEventListener("mousedown", down);
    document.addEventListener("keydown", esc, true);
    return () => {
      document.removeEventListener("mousedown", down);
      document.removeEventListener("keydown", esc, true);
    };
  }, [open]);
  useEffect(() => {
    return () => audio.current?.pause();
  }, []);

  const current = v?.voices?.find((x) => x.id === voice) ?? v?.voices?.[0];
  function play(id: string) {
    audio.current?.pause();
    if (playing === id) {
      setPlaying(null);
      return;
    }
    // The browser keeps the sample (cache-control), and the server makes each voice's sample once.
    const a = new Audio(`/api/bots/voices/sample?voice=${encodeURIComponent(id)}`);
    audio.current = a;
    setPlaying(id);
    a.onended = () => setPlaying(null);
    a.onerror = () => setPlaying(null);
    a.play().catch(() => setPlaying(null));
  }
  const step = Math.max(0, SPEED_STEPS.indexOf(speed));

  return (
    <section className="bp-sec" aria-labelledby="bp-voice">
      <h4 id="bp-voice">Voice chat</h4>
      <div className="bp-voice-row" ref={box}>
        <span className="bp-row-name">Voice</span>
        {v?.available ? (
          <button
            type="button"
            className="bp-voice-chip"
            aria-haspopup="dialog"
            aria-expanded={open}
            aria-label={`Voice: ${current?.name ?? "default"}. Change`}
            onClick={() => setOpen(!open)}
          >
            {current?.name ?? "Default"}
            <Icon name="chevronDown" size={14} />
          </button>
        ) : (
          <span className="note">{v ? v.why : "Loading…"}</span>
        )}
        {open && v?.available && (
          <div className="bp-voice-pop" role="dialog" aria-label="Voice">
            <label className="bp-voice-speed">
              <span>Speed</span>
              <input
                type="range"
                min={0}
                max={2}
                step={1}
                value={step}
                disabled={!canEdit}
                aria-valuetext={speed === 1 ? "Normal" : speed < 1 ? "Slower" : "Faster"}
                style={{ "--fill": `${step * 50}%` } as React.CSSProperties}
                onChange={(e) => onVoice({ speed: SPEED_STEPS[Number(e.target.value)] ?? 1 })}
              />
              <span className="bp-voice-x">{speed.toFixed(1)}x</span>
            </label>
            <ul className="bp-voice-grid">
              {v.voices.map((x) => {
                const on = x.id === current?.id;
                return (
                  <li key={x.id} className={`bp-voice-card ${on ? "on" : ""}`}>
                    <button
                      type="button"
                      className="bp-voice-pick"
                      aria-pressed={on}
                      disabled={!canEdit}
                      onClick={() => onVoice({ voice: x.id })}
                    >
                      <span className="bp-voice-av">{on && <BotAvatarIcon bot={bot} size={20} />}</span>
                      <span className="bp-voice-name">{x.name}</span>
                      {x.line && <span className="bp-voice-line">{x.line}</span>}
                    </button>
                    <button
                      type="button"
                      className="bp-voice-play"
                      aria-label={playing === x.id ? `Stop the ${x.name} sample` : `Play a ${x.name} sample`}
                      onClick={() => play(x.id)}
                    >
                      <Icon name={playing === x.id ? "stop" : "play"} size={14} />
                    </button>
                  </li>
                );
              })}
            </ul>
            <label className="bp-voice-foot">
              <span>Language</span>
              <select value={language ?? "en"} onChange={(e) => onVoice({ language: e.target.value })}>
                {(v.languages ?? [{ id: "en", label: "English" }]).map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.id === "auto" ? "Auto-detect" : l.label}
                  </option>
                ))}
              </select>
            </label>
            {!canEdit && <p className="note">The voice is the bot's: a workspace admin picks it.</p>}
            {v.metered && <p className="note">Answers read aloud count towards your plan's AI allowance.</p>}
          </div>
        )}
      </div>
    </section>
  );
}
