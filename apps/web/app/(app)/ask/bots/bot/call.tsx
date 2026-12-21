"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { createContext, useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import "./call.css";
import type { BotAvatar } from "@/lib/bot-avatar";
import { CALL_LANGUAGES, CALL_SPEEDS, type CallMode, type CallPrefs, nextPiece } from "@/lib/bot-call";
import { ApiError, api } from "@/lib/client";
import { BotAvatarIcon } from "./avatar";
import { Icon } from "./icons";
import { levelOf, micError, postAudio, SPEAKING_LEVEL, turnEnded } from "./voice";

export type CallBot = { id: string; name: string; avatar?: Partial<BotAvatar> | null };
export type CallPhase = "connecting" | "listening" | "thinking" | "speaking";
export type CallTurn = { id: string; who: "you" | "bot"; text: string };

export const PHASE_LABEL: Record<CallPhase, string> = {
  connecting: "Connecting…",
  listening: "Listening…",
  thinking: "Thinking…",
  speaking: "Speaking…",
};

export interface CallSnapshot {
  bot: CallBot;
  callId: string | null;
  phase: CallPhase;
  muted: boolean;
  /** Microphone loudness 0..1 while listening (the bar's level dots). */
  level: number;
  /** Push to talk: the talk button is held. */
  holding: boolean;
  turns: CallTurn[];
  prefs: CallPrefs;
  /** An admin: the voice and speed are the bot's, so only admins change them here. */
  canEdit: boolean;
  error: string;
}

type Piece = { from: number; to: number; audio: Promise<string | null> };

/**
 * One voice call with a bot, independent of React so it survives moving between pages: the microphone, voice activity
 * (hands-free) or the talk button (push to talk), sending each turn to our speech-to-text, following the bot's answer
 * as it streams and reading it aloud piece by piece (speech starts before the answer is finished), and barge-in
 * (talking over the bot stops it). Nothing here is realtime-model specific: every turn is an ordinary bot run.
 */
export class CallEngine {
  snap: CallSnapshot;
  private subs = new Set<() => void>();
  private stream: MediaStream | null = null;
  private ctx: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private buf: Float32Array<ArrayBuffer> | null = null;
  private recorder: MediaRecorder | null = null;
  private tick: ReturnType<typeof setInterval> | null = null;
  private poller: ReturnType<typeof setInterval> | null = null;
  private es: EventSource | null = null;
  private slug = "";
  private alive = false;
  private vad = { spoke: false, quietSince: null as number | null, startedAt: 0 };
  private loud = 0;
  private sendNext = false;
  // The answer being read: messages after `afterSeq`, the bot's reply id, how far it has been queued.
  private answer: { afterSeq: number; id: string | null; queued: number; final: boolean; turnEndAt: number } | null =
    null;
  private queue: Piece[] = [];
  private player: HTMLAudioElement | null = null;
  private playing = false;
  private startedAt = Date.now();
  private stats = { interruptions: 0, waits: [] as number[] };

  constructor(bot: CallBot) {
    this.snap = {
      bot,
      callId: null,
      phase: "connecting",
      muted: false,
      level: 0,
      holding: false,
      turns: [],
      prefs: {},
      canEdit: false,
      error: "",
    };
  }

  subscribe = (f: () => void) => {
    this.subs.add(f);
    return () => this.subs.delete(f);
  };
  private set(p: Partial<CallSnapshot>) {
    this.snap = { ...this.snap, ...p };
    for (const f of this.subs) f();
  }
  private get mode(): CallMode {
    return this.snap.prefs.mode ?? "handsfree";
  }

  async start() {
    const id = this.snap.bot.id;
    try {
      const dm = await api<{ room: { slug: string }; prefs: CallPrefs; canEdit?: boolean }>(`/api/bots/${id}/dm`);
      this.slug = dm.room.slug;
      this.set({ prefs: dm.prefs ?? {}, canEdit: !!dm.canEdit });
      const s = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      this.stream = s;
      const ac = new AudioContext();
      this.ctx = ac;
      const an = ac.createAnalyser();
      an.fftSize = 1024;
      ac.createMediaStreamSource(s).connect(an);
      this.analyser = an;
      this.buf = new Float32Array(an.fftSize);
      const { call } = await api<{ call: { id: string } }>(`/api/bots/${id}/dm/call`, { method: "POST" });
      this.set({ callId: call.id });
      this.alive = true;
      this.startedAt = Date.now();
      this.es = new EventSource(`/api/bots/rooms/${this.slug}/stream`);
      this.es.addEventListener("change", () => this.follow());
      this.tick = setInterval(() => this.onTick(), 50);
      this.listen();
    } catch (e) {
      const msg = e instanceof ApiError ? e.message : micError(e);
      this.teardown();
      this.set({ error: msg });
      throw new Error(msg);
    }
  }

  /** Hang up: stop everything, tell the server (it logs the call and the bot writes its follow-up). */
  async end() {
    const callId = this.snap.callId;
    const wasAlive = this.alive;
    this.teardown();
    if (!callId || !wasAlive) return;
    const w = this.stats.waits;
    await api(`/api/bots/${this.snap.bot.id}/dm/call/${callId}`, {
      method: "POST",
      json: {
        seconds: Math.round((Date.now() - this.startedAt) / 1000),
        interruptions: this.stats.interruptions,
        avgWaitMs: w.length ? Math.round(w.reduce((a, b) => a + b, 0) / w.length) : null,
        mode: this.mode,
      },
    }).catch(() => {});
  }

  private teardown() {
    this.alive = false;
    if (this.tick) clearInterval(this.tick);
    if (this.poller) clearInterval(this.poller);
    this.tick = this.poller = null;
    this.es?.close();
    this.es = null;
    this.stopRecorder(false);
    this.silence();
    for (const t of this.stream?.getTracks() ?? []) t.stop();
    this.stream = null;
    this.ctx?.close().catch(() => {});
    this.ctx = null;
  }

  setMuted(m: boolean) {
    for (const t of this.stream?.getAudioTracks?.() ?? []) t.enabled = !m;
    this.set({ muted: m });
  }

  async savePrefs(p: CallPrefs) {
    const prev = this.mode;
    const out = await api<{ prefs: CallPrefs }>(`/api/bots/${this.snap.bot.id}/dm`, { method: "PATCH", json: p });
    this.set({ prefs: out.prefs });
    if (this.alive && prev !== this.mode && this.snap.phase === "listening") {
      this.stopRecorder(false);
      this.listen();
    }
  }

  /** Push to talk: hold to speak (interrupts the bot), release to send. */
  pressTalk() {
    if (!this.alive || this.snap.muted) return;
    if (this.snap.phase === "speaking" || this.snap.phase === "thinking") this.interrupt();
    this.set({ holding: true, phase: "listening" });
    this.record();
  }
  releaseTalk() {
    if (!this.snap.holding) return;
    this.set({ holding: false });
    this.sendNext = true;
    this.stopRecorder(true);
  }
  /** Hands-free: send what was said so far without waiting for the pause. */
  sendNow() {
    this.sendNext = true;
    this.stopRecorder(true);
  }

  private listen() {
    if (!this.alive) return;
    this.set({ phase: "listening", level: 0 });
    if (this.mode === "handsfree") this.record();
  }

  private record() {
    if (!this.stream || this.recorder?.state === "recording") return;
    const r = new MediaRecorder(this.stream);
    const chunks: Blob[] = [];
    r.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    this.vad = { spoke: false, quietSince: null, startedAt: Date.now() };
    this.sendNext = false;
    r.onstop = () => {
      if (!this.alive) return;
      const spoke = this.vad.spoke || this.sendNext;
      this.sendNext = false;
      if (!spoke) return this.listen();
      void this.sendTurn(new Blob(chunks, { type: r.mimeType }));
    };
    this.recorder = r;
    r.start();
  }

  private stopRecorder(send: boolean) {
    const r = this.recorder;
    this.recorder = null;
    if (r?.state !== "recording") return;
    if (!send) r.onstop = null;
    r.stop();
  }

  private onTick() {
    if (!this.alive || !this.analyser || !this.buf) return;
    const lvl = this.snap.muted ? 0 : levelOf(this.analyser, this.buf);
    const now = Date.now();
    const phase = this.snap.phase;
    if (phase === "listening") {
      if (Math.abs(lvl - this.snap.level) > 0.004) this.set({ level: Math.min(1, lvl * 8) });
      if (this.recorder?.state !== "recording" || this.mode === "ptt") return;
      if (lvl > SPEAKING_LEVEL) {
        this.vad.spoke = true;
        this.vad.quietSince = null;
      } else if (this.vad.quietSince === null) this.vad.quietSince = now;
      if (turnEnded(this.vad, now)) this.stopRecorder(true);
    } else if (phase === "speaking" && this.mode === "handsfree") {
      // Barge-in: about 300 ms of clear speech over the bot stops it and starts the person's turn.
      this.loud = lvl > SPEAKING_LEVEL * 2 ? this.loud + 1 : 0;
      if (this.loud >= 6) {
        this.loud = 0;
        this.interrupt();
        this.listen();
        this.vad.spoke = true;
      }
    }
  }

  /** Stop reading the current answer and forget the rest of it (the written follow-up carries the detail). */
  private interrupt() {
    if (this.snap.phase === "speaking") this.stats.interruptions++;
    this.answer = null;
    if (this.poller) clearInterval(this.poller);
    this.poller = null;
    this.silence();
  }

  private silence() {
    this.queue = [];
    this.playing = false;
    if (this.player) {
      this.player.onended = null;
      this.player.pause();
    }
  }

  private async sendTurn(blob: Blob) {
    this.set({ phase: "thinking", level: 0 });
    const turnEndAt = Date.now();
    const fd = new FormData();
    fd.set("file", new File([blob], "speech.webm", { type: blob.type || "audio/webm" }));
    if (this.snap.callId) fd.set("callId", this.snap.callId);
    try {
      const out = await postAudio<{ text: string; message: { id: string; seq: number }; hint?: string }>(
        `/api/bots/${this.snap.bot.id}/dm/voice`,
        fd,
      );
      if (!this.alive) return;
      this.set({ turns: [...this.snap.turns, { id: out.message.id, who: "you", text: out.text }] });
      if (out.hint) {
        this.set({ error: out.hint });
        return this.listen();
      }
      this.answer = { afterSeq: out.message.seq, id: null, queued: 0, final: false, turnEndAt };
      // The live stream wakes us on every change; a slow poll covers a dropped stream.
      if (this.poller) clearInterval(this.poller);
      this.poller = setInterval(() => this.follow(), 1500);
      await this.follow();
    } catch (e) {
      if (!this.alive) return;
      if ((e as ApiError).code !== "no_speech") this.set({ error: (e as Error).message });
      this.listen();
    }
  }

  /** Read the newest state of the bot's reply and queue whatever is ready to be spoken. */
  async follow() {
    const a = this.answer;
    if (!this.alive || !a) return;
    let r: { messages: { id: string; seq: number; authorType: string; body: string; state: string | null }[] };
    try {
      r = await api(`/api/bots/rooms/${this.slug}/messages?after=${a.afterSeq}`);
    } catch {
      return;
    }
    if (this.answer !== a) return;
    const m = r.messages.find((x) => x.authorType === "bot" && (a.id === null || x.id === a.id));
    if (!m || m.state === "thinking") return;
    a.id = m.id;
    a.final = !m.state;
    this.upsertBotTurn(m.id, m.body);
    for (let to = nextPiece(m.body, a.queued, a.final); to !== null; to = nextPiece(m.body, a.queued, a.final)) {
      const from = a.queued;
      a.queued = to;
      if (!m.body.slice(from, to).trim()) continue;
      const first = from === 0;
      this.queue.push({ from, to, audio: this.fetchSpeech(m.id, from, to, first ? Date.now() - a.turnEndAt : null) });
    }
    if (!this.playing) void this.playNext();
    if (a.final && a.queued >= m.body.length) {
      if (this.poller) clearInterval(this.poller);
      this.poller = null;
      if (!this.playing && !this.queue.length) {
        this.answer = null;
        this.listen();
      }
    }
  }

  private upsertBotTurn(id: string, text: string) {
    const t = this.snap.turns;
    const i = t.findIndex((x) => x.id === id);
    if (i >= 0 && t[i]!.text === text) return;
    this.set({ turns: i >= 0 ? t.map((x) => (x.id === id ? { ...x, text } : x)) : [...t, { id, who: "bot", text }] });
  }

  private async fetchSpeech(messageId: string, from: number, to: number, sinceTurnMs: number | null) {
    try {
      const res = await fetch(`/api/bots/${this.snap.bot.id}/dm/speak`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ messageId, from, to, ...(sinceTurnMs !== null ? { sinceTurnMs } : {}) }),
      });
      if (!res.ok) {
        const b = await res.json().catch(() => ({}));
        throw new Error(b.error ?? "The answer couldn't be read aloud");
      }
      if (sinceTurnMs !== null) this.stats.waits.push(sinceTurnMs);
      return URL.createObjectURL(await res.blob());
    } catch (e) {
      if (this.alive) this.set({ error: (e as Error).message });
      return null;
    }
  }

  private async playNext(): Promise<void> {
    const p = this.queue.shift();
    if (!p) {
      this.playing = false;
      if (this.answer?.final && this.alive) {
        this.answer = null;
        this.listen();
      } else if (this.alive && this.answer) this.set({ phase: "thinking" });
      return;
    }
    this.playing = true;
    const url = await p.audio;
    if (!this.playing || !this.alive) return;
    if (!url) return this.playNext();
    const a = this.player ?? new Audio();
    this.player = a;
    a.src = url;
    a.onended = () => {
      URL.revokeObjectURL(url);
      void this.playNext();
    };
    this.set({ phase: "speaking" });
    this.loud = 0;
    try {
      await a.play();
    } catch {
      void this.playNext();
    }
  }
}

type CallApi = {
  snap: CallSnapshot | null;
  start: (bot: CallBot) => Promise<void>;
  end: () => Promise<void>;
  engine: CallEngine | null;
};
const CallCtx = createContext<CallApi | null>(null);

/** The call in progress, if any; null outside the app layout (tests and pages without the provider). */
export function useCall(): CallApi | null {
  return useContext(CallCtx);
}

const noop = () => () => {};

/**
 * Holds the voice call for the whole app, so it carries on while the person moves between pages. The call bar floats
 * over the top centre of the bot's chat column on its page (the chat stays readable and typable underneath), and as
 * a small pill at the top of any other page; on phones it is a slim bar under the header.
 */
export function CallProvider({ children }: { children: React.ReactNode }) {
  const [engine, setEngine] = useState<CallEngine | null>(null);
  const snap = useSyncExternalStore(
    engine?.subscribe ?? noop,
    () => engine?.snap ?? null,
    () => null,
  );
  const engineRef = useRef<CallEngine | null>(null);
  engineRef.current = engine;

  const end = useCallback(async () => {
    const e = engineRef.current;
    setEngine(null);
    await e?.end();
  }, []);

  const start = useCallback(
    async (bot: CallBot) => {
      if (engineRef.current) await end();
      const e = new CallEngine(bot);
      setEngine(e);
      try {
        await e.start();
      } catch {
        // The bar shows the error until it is closed.
      }
    },
    [end],
  );

  useEffect(() => {
    return () => {
      void engineRef.current?.end();
    };
  }, []);

  return (
    <CallCtx.Provider value={{ snap, start, end, engine }}>
      {children}
      {engine && snap && <CallBar engine={engine} snap={snap} onEnd={end} />}
    </CallCtx.Provider>
  );
}

/** Where the bar docks on the bot's own page (the top of its chat column). */
export function CallSlot({ botId }: { botId: string }) {
  return <div className="call-slot" data-call-bot={botId} />;
}

function useSlot(botId: string): HTMLElement | null {
  const path = usePathname();
  const [el, setEl] = useState<HTMLElement | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: look for the slot again after each page change
  useEffect(() => {
    const find = () =>
      setEl(document.querySelector<HTMLElement>(`.call-slot[data-call-bot="${CSS.escape(botId)}"]`) ?? null);
    find();
    const mo = new MutationObserver(find);
    mo.observe(document.body, { childList: true, subtree: true });
    return () => mo.disconnect();
  }, [botId, path]);
  return el;
}

function Level({ snap }: { snap: CallSnapshot }) {
  const bars = [0.55, 0.8, 1, 0.8, 0.55];
  return (
    <span className={`call-level p-${snap.phase}${snap.muted ? " muted" : ""}`} aria-hidden="true">
      {bars.map((w, i) => (
        <i
          // biome-ignore lint/suspicious/noArrayIndexKey: fixed set of five bars
          key={i}
          style={
            snap.phase === "listening"
              ? { transform: `scaleY(${0.25 + Math.min(1, snap.level * w * 1.6) * 0.75})` }
              : {}
          }
        />
      ))}
    </span>
  );
}

export function CallBar({ engine, snap, onEnd }: { engine: CallEngine; snap: CallSnapshot; onEnd: () => void }) {
  const slot = useSlot(snap.bot.id);
  const [panel, setPanel] = useState<"" | "settings" | "transcript">("");
  const docked = !!slot;
  const ptt = (snap.prefs.mode ?? "handsfree") === "ptt";
  const status = snap.error && snap.phase !== "speaking" ? snap.error : PHASE_LABEL[snap.phase];

  const bar = (
    <section className={`call-bar${docked ? " docked" : " floating"}`} aria-label={`Call with ${snap.bot.name}`}>
      <div className="call-pill">
        <Link href={`/ask/bots/dm/${snap.bot.id}`} className="call-who" title={`Open ${snap.bot.name}`}>
          <BotAvatarIcon bot={snap.bot} size={28} />
          <span className="call-name">{snap.bot.name}</span>
        </Link>
        <Level snap={snap} />
        <span className="call-status" role="status" aria-live="polite">
          {snap.muted ? "Muted" : status}
        </span>
        {ptt && (
          <button
            type="button"
            className={`call-talk${snap.holding ? " on" : ""}`}
            onPointerDown={(e) => {
              e.currentTarget.setPointerCapture?.(e.pointerId);
              engine.pressTalk();
            }}
            onPointerUp={() => engine.releaseTalk()}
            onPointerCancel={() => engine.releaseTalk()}
            onKeyDown={(e) => {
              if ((e.key === " " || e.key === "Enter") && !e.repeat) {
                e.preventDefault();
                engine.pressTalk();
              }
            }}
            onKeyUp={(e) => {
              if (e.key === " " || e.key === "Enter") engine.releaseTalk();
            }}
            disabled={snap.phase === "connecting" || snap.muted}
          >
            {snap.holding ? "Release to send" : "Hold to talk"}
          </button>
        )}
        {!ptt && snap.phase === "listening" && !snap.muted && (
          <button type="button" className="call-ib call-send" onClick={() => engine.sendNow()} title="Send now">
            <Icon name="send" size={16} />
            <span className="sr-only">Send what I said now</span>
          </button>
        )}
        <button
          type="button"
          className={`call-ib${panel === "settings" ? " on" : ""}`}
          aria-label="Call settings"
          aria-expanded={panel === "settings"}
          onClick={() => setPanel(panel === "settings" ? "" : "settings")}
        >
          <Icon name="gear" size={16} />
        </button>
        <button
          type="button"
          className={`call-ib${panel === "transcript" ? " on" : ""}`}
          aria-label={panel === "transcript" ? "Hide the call's text" : "Show the call's text"}
          aria-expanded={panel === "transcript"}
          onClick={() => setPanel(panel === "transcript" ? "" : "transcript")}
        >
          <Icon name="chat" size={16} />
        </button>
        <button
          type="button"
          className={`call-ib${snap.muted ? " warn" : ""}`}
          aria-label={snap.muted ? "Unmute microphone" : "Mute microphone"}
          aria-pressed={snap.muted}
          onClick={() => engine.setMuted(!snap.muted)}
        >
          <Icon name={snap.muted ? "micOff" : "mic"} size={16} />
        </button>
        <button type="button" className="call-ib call-hang" aria-label="Hang up" onClick={onEnd}>
          <Icon name="hangup" size={18} />
        </button>
      </div>
      {panel === "settings" && <CallSettings engine={engine} snap={snap} />}
      {panel === "transcript" && <CallTranscript snap={snap} />}
    </section>
  );
  return slot ? createPortal(bar, slot) : bar;
}

type Voices = {
  available: boolean;
  voices: { id: string; name: string }[];
  languages?: { id: string; label: string }[];
};

function CallSettings({ engine, snap }: { engine: CallEngine; snap: CallSnapshot }) {
  const [voices, setVoices] = useState<Voices | null>(null);
  const [err, setErr] = useState("");
  useEffect(() => {
    api<Voices>("/api/bots/voices")
      .then(setVoices)
      .catch(() => setVoices({ available: false, voices: [] }));
  }, []);
  const save = (p: CallPrefs) => {
    setErr("");
    engine.savePrefs(p).catch((e) => setErr(e.message));
  };
  const p = snap.prefs;
  return (
    <section className="call-drop" aria-label="Call settings">
      {err && <p className="err">{err}</p>}
      <label>
        Voice
        <select
          value={p.voice ?? voices?.voices?.[0]?.id ?? ""}
          disabled={!voices?.available || !snap.canEdit}
          onChange={(e) => save({ voice: e.target.value })}
        >
          {(voices?.voices ?? []).map((v) => (
            <option key={v.id} value={v.id}>
              {v.name}
            </option>
          ))}
        </select>
      </label>
      <label>
        Speed
        <select
          value={String(p.speed ?? 1)}
          disabled={!snap.canEdit}
          onChange={(e) => save({ speed: Number(e.target.value) })}
        >
          {CALL_SPEEDS.map((s) => (
            <option key={s} value={s}>
              {s === 1 ? "Normal" : s < 1 ? "Slower" : "Faster"}
            </option>
          ))}
        </select>
      </label>
      <label>
        I speak
        <select value={p.language ?? "en"} onChange={(e) => save({ language: e.target.value })}>
          {(voices?.languages ?? CALL_LANGUAGES).map((l) => (
            <option key={l.id} value={l.id}>
              {l.label}
            </option>
          ))}
        </select>
      </label>
      <fieldset>
        <legend>How I talk</legend>
        <label className="call-radio">
          <input
            type="radio"
            name="call-mode"
            checked={(p.mode ?? "handsfree") === "handsfree"}
            onChange={() => save({ mode: "handsfree" })}
          />
          Hands-free (it hears when I stop; talking interrupts it)
        </label>
        <label className="call-radio">
          <input type="radio" name="call-mode" checked={p.mode === "ptt"} onChange={() => save({ mode: "ptt" })} />
          Push to talk (hold the button)
        </label>
      </fieldset>
    </section>
  );
}

function CallTranscript({ snap }: { snap: CallSnapshot }) {
  const end = useRef<HTMLDivElement>(null);
  const n = snap.turns.length;
  const last = snap.turns.at(-1)?.text.length ?? 0;
  // biome-ignore lint/correctness/useExhaustiveDependencies: follow the newest words
  useEffect(() => {
    end.current?.scrollIntoView?.({ block: "end" });
  }, [n, last]);
  return (
    <section className="call-drop call-text" aria-label="What was said in this call">
      {n === 0 ? (
        <p className="note">Nothing said yet.</p>
      ) : (
        snap.turns.map((t) => (
          <p key={t.id} className={`call-turn ${t.who}`}>
            <b>{t.who === "you" ? "You" : snap.bot.name}</b> {t.text}
          </p>
        ))
      )}
      <div ref={end} />
    </section>
  );
}

/** The composer's call button: starts a call with this bot, or hangs up the one in progress. */
export function CallButton({ bot, disabled }: { bot: CallBot; disabled?: boolean }) {
  const call = useCall();
  if (!call) return null;
  const mine = call.snap?.bot.id === bot.id;
  return (
    <button
      type="button"
      className={`icon-btn bp-ib bp-call ${mine ? "bp-rec" : ""}`}
      aria-label={mine ? "Hang up" : "Start a voice call"}
      aria-pressed={mine}
      title={mine ? "Hang up" : `Call ${bot.name}`}
      disabled={disabled && !mine}
      onClick={() => (mine ? call.end() : call.start(bot))}
    >
      <Icon name="wave" />
    </button>
  );
}
