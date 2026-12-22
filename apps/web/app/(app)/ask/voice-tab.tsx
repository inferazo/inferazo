"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, fmtDate } from "@/lib/client";
import { useMode, WhereItRuns } from "@/lib/mode-context";
import { ModelsTable } from "../media/shared";
import { OnYourServer } from "../on-your-server";
import { OnServerVoice } from "./voice-server";

interface Clip {
  id: string;
  title: string;
  text: string;
  voice: string;
  modelName: string;
  label: string | null;
  speed: number;
  format: "mp3" | "wav";
  status: "running" | "ready" | "failed";
  error: string | null;
  createdAt: string;
  url: string | null;
}

/** Voice tab of Ask (/ask/voice): speech to text on our own STT service (both modes), and text to speech. */
export function VoiceTab() {
  return (
    <>
      <SpeechToText />
      <TextToSpeech />
    </>
  );
}

export function fmtSeconds(s: number | null): string {
  if (s === null) return "";
  if (s < 60) return `${Math.round(s)} s`;
  return `${Math.floor(s / 60)} min ${Math.round(s % 60)} s`;
}

function SpeechToText() {
  const [file, setFile] = useState<File | null>(null);
  const [rec, setRec] = useState<MediaRecorder | null>(null);
  const [recStart, setRecStart] = useState(0);
  const [elapsed, setElapsed] = useState(0);
  const [busy, setBusy] = useState(false);
  const [out, setOut] = useState<{ text: string; durationS: number | null } | null>(null);
  const [err, setErr] = useState("");
  const [copied, setCopied] = useState(false);
  const chunks = useRef<Blob[]>([]);

  useEffect(() => {
    if (!rec) return;
    const t = setInterval(() => setElapsed((Date.now() - recStart) / 1000), 500);
    return () => clearInterval(t);
  }, [rec, recStart]);

  async function send(f: File) {
    setBusy(true);
    setErr("");
    setOut(null);
    setCopied(false);
    try {
      const fd = new FormData();
      fd.append("file", f);
      setOut(await api("/api/voice/transcribe", { method: "POST", body: fd }));
    } catch (e) {
      setErr((e as Error).message);
    }
    setBusy(false);
  }

  async function startRec() {
    setErr("");
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const r = new MediaRecorder(stream);
      chunks.current = [];
      r.ondataavailable = (e) => chunks.current.push(e.data);
      r.onstop = () => {
        for (const t of stream.getTracks()) t.stop();
        const type = r.mimeType || "audio/webm";
        const ext = type.includes("mp4") ? "m4a" : type.includes("ogg") ? "ogg" : "webm";
        const f = new File(chunks.current, `recording.${ext}`, { type });
        setFile(f);
        send(f);
      };
      r.start();
      setRecStart(Date.now());
      setElapsed(0);
      setRec(r);
    } catch {
      setErr("The browser didn't allow the microphone. Upload a file instead.");
    }
  }

  return (
    <section aria-labelledby="stt-h">
      <h2 id="stt-h">Speech to text</h2>
      <WhereItRuns work="stt" />
      <div className="card">
        <div className="row" style={{ flexWrap: "wrap", gap: 10 }}>
          {rec ? (
            <button
              type="button"
              className="btn"
              onClick={() => {
                rec.stop();
                setRec(null);
              }}
            >
              Stop recording ({fmtSeconds(elapsed)})
            </button>
          ) : (
            <button type="button" className="btn" disabled={busy} onClick={startRec}>
              Record
            </button>
          )}
          <span className="note">or</span>
          <label htmlFor="stt-file" className="sr-only">
            Audio file
          </label>
          <input
            id="stt-file"
            name="stt-file"
            type="file"
            accept="audio/*,video/webm,video/mp4"
            disabled={busy || !!rec}
            onChange={(e) => setFile(e.target.files?.[0] ?? null)}
          />
          <button type="button" className="btn g" disabled={busy || !!rec || !file} onClick={() => file && send(file)}>
            {busy ? "Transcribing…" : "Transcribe file"}
          </button>
        </div>
        <p className="note">English speech, up to 25 MB. The audio is transcribed and not kept.</p>
        {err && <p className="err">{err}</p>}
        {out && (
          <>
            <label htmlFor="stt-text">
              Transcript{out.durationS !== null ? ` (${fmtSeconds(out.durationS)} of audio)` : ""}
            </label>
            <textarea id="stt-text" name="stt-text" rows={5} readOnly value={out.text || "(No speech heard.)"} />
            <button
              type="button"
              className="btn g small"
              disabled={!out.text}
              onClick={async () => {
                await navigator.clipboard.writeText(out.text);
                setCopied(true);
              }}
            >
              {copied ? "Copied" : "Copy text"}
            </button>
          </>
        )}
      </div>
    </section>
  );
}

function TextToSpeech() {
  const { mode } = useMode();
  const [d, setD] = useState<any>(null);
  const [err, setErr] = useState("");
  const load = useCallback(async () => setD(await api("/api/voice")), []);
  useEffect(() => {
    load().catch((e) => setErr(e.message));
  }, [load]);
  if (!d) return <p className="note">{err || "Loading…"}</p>;
  if (d.runsHere) return <OnServerVoice />;
  if (d.trial) return <TrialSpeech d={d} />;
  return (
    <section>
      <h2>Text to speech</h2>
      <OnYourServer
        what="Type a phone greeting, training script or answer, pick a voice and speed, and download MP3 or WAV; clone a colleague's voice only with their recorded consent."
        why={
          mode === "saas"
            ? "Speech isn't switched on at app.inferazo.com."
            : "No speech service is set up on this server yet."
        }
      />
      <h3>Voice models on an install</h3>
      <ModelsTable offered={d.catalog.offered} notOffered={d.catalog.notOffered} />
    </section>
  );
}

function TrialSpeech({ d }: { d: any }) {
  const t = d.trial;
  const [text, setText] = useState("");
  const [voice, setVoice] = useState<string>(t.speech.voices[0]?.id ?? "");
  const [speed, setSpeed] = useState(1);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [clips, setClips] = useState<Clip[]>(d.clips);
  const [used, setUsed] = useState<number>(t.used.speech);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const running = clips.filter((c) => c.status === "running").map((c) => c.id);
    if (timer.current) clearTimeout(timer.current);
    if (!running.length) return;
    timer.current = setTimeout(async () => {
      try {
        const r = await api(`/api/voice/items?ids=${running.join(",")}`);
        const byId = new Map((r.clips as Clip[]).map((c) => [c.id, c]));
        setClips((cur) => cur.map((c) => byId.get(c.id) ?? c));
      } catch {}
    }, 1500);
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, [clips]);

  async function speak() {
    setErr("");
    setBusy(true);
    try {
      const r = await api("/api/voice", { method: "POST", json: { text, voice, speed } });
      const fresh = await api(`/api/voice/items?ids=${r.id}`);
      setClips((cur) => [...fresh.clips, ...cur]);
      setUsed((u) => u + 1);
    } catch (e) {
      setErr((e as Error).message);
    }
    setBusy(false);
  }

  const left = Math.max(0, t.limits.speechPerDay - used);
  const voiceName = (id: string) => t.speech.voices.find((v: { id: string }) => v.id === id)?.name ?? id;
  return (
    <section aria-labelledby="tts-h">
      <h2 id="tts-h">Text to speech</h2>
      <p className="note am">{t.warning}</p>
      <p className="note">{t.speech.label}</p>
      <div className="card">
        <label htmlFor="tts-text">Text</label>
        <textarea
          id="tts-text"
          name="tts-text"
          rows={4}
          maxLength={4000}
          value={text}
          placeholder="Thank you for calling. We're open Monday to Friday, 8:30 to 5:30."
          onChange={(e) => setText(e.target.value)}
        />
        <span className="lbl">Voice</span>
        <div className="opts">
          {t.speech.voices.map((v: { id: string; name: string }) => (
            <button
              key={v.id}
              type="button"
              className="opt"
              aria-pressed={voice === v.id}
              onClick={() => setVoice(v.id)}
            >
              {v.name}
            </button>
          ))}
        </div>
        <span className="lbl">Speed</span>
        <div className="opts">
          {t.speech.speeds.map((s: number) => (
            <button key={s} type="button" className="opt" aria-pressed={speed === s} onClick={() => setSpeed(s)}>
              {s.toFixed(1)}×
            </button>
          ))}
        </div>
        <div className="row" style={{ marginTop: 14, flexWrap: "wrap" }}>
          <button type="button" className="btn" disabled={busy || !text.trim() || !voice || left === 0} onClick={speak}>
            {busy ? "Starting…" : "Speak"}
          </button>
          <span className="note">
            {left} of {t.limits.speechPerDay} clips left today. Each costs well under a cent of your AI allowance.
          </span>
        </div>
        {err && <p className="err">{err}</p>}
      </div>
      <h3>Clips</h3>
      {clips.length === 0 ? (
        <p className="note">Nothing spoken yet. Type a sentence above and press Speak.</p>
      ) : (
        clips.map((c) => (
          <div key={c.id} style={{ borderBottom: "1px solid var(--ln)", padding: "10px 0" }}>
            <b>{c.title}</b>{" "}
            <span className="note">
              {fmtDate(c.createdAt)} · {voiceName(c.voice)} · {c.modelName}
            </span>
            {c.url && (
              // biome-ignore lint/a11y/useMediaCaption: the clip's text is shown with it
              <audio
                src={c.url}
                controls
                preload="metadata"
                style={{ display: "block", marginTop: 6, maxWidth: "100%" }}
              />
            )}
            {c.status === "running" && <span className="pill am">Speaking…</span>}
            {c.status === "failed" && <div className="rd">{c.error ?? "Failed"}</div>}
            {c.label && <p className="note">{c.label}</p>}
            <div className="row" style={{ gap: 8 }}>
              {c.url && (
                <a className="btn g small" href={`${c.url}?download=1`}>
                  Download MP3
                </a>
              )}
              {c.status !== "running" && (
                <button
                  type="button"
                  className="btn g small"
                  onClick={async () => {
                    try {
                      await api(`/api/voice/${c.id}`, { method: "DELETE" });
                      setClips((cur) => cur.filter((x) => x.id !== c.id));
                    } catch (e) {
                      setErr((e as Error).message);
                    }
                  }}
                >
                  Delete
                </button>
              )}
            </div>
          </div>
        ))
      )}
      <h3>Voice models on an install</h3>
      <ModelsTable offered={d.catalog.offered} notOffered={d.catalog.notOffered} />
    </section>
  );
}
