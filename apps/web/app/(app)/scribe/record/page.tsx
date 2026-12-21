"use client";
import { consentFor, templateById } from "@inferazo/scribe/templates";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { api, fmtDate } from "@/lib/client";
import { LiveSender, type LiveState } from "@/lib/live-recording";
import { useMode } from "@/lib/mode-context";

const fmt = (s: number) => `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;

/** A recording left open by a tab that was closed or lost mid-meeting. */
interface OpenSession {
  id: string;
  title: string;
  received: number[];
  createdAt: string;
}

/** How long each clip for the live transcript lasts. */
const CLIP_SECONDS = 20;

function pickMime(): string {
  for (const m of ["audio/webm;codecs=opus", "audio/ogg;codecs=opus", "audio/mp4", "audio/webm"]) {
    if (typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(m)) return m;
  }
  return "";
}

export default function Record() {
  const router = useRouter();
  const [consent, setConsent] = useState(false);
  /** The note template picked on the Scribe page (?template=); it decides the consent wording. */
  const [template, setTemplate] = useState("");
  const [mics, setMics] = useState<MediaDeviceInfo[]>([]);
  const [mic, setMic] = useState("");
  const [title, setTitle] = useState("");
  const [state, setState] = useState<"idle" | "recording" | "paused" | "sending" | "failed">("idle");
  const [secs, setSecs] = useState(0);
  const [level, setLevel] = useState(0);
  const [err, setErr] = useState("");
  const rec = useRef<MediaRecorder | null>(null);
  const chunks = useRef<Blob[]>([]);
  const stream = useRef<MediaStream | null>(null);
  const audioCtx = useRef<AudioContext | null>(null);
  const raf = useRef(0);
  const pending = useRef<File | null>(null);
  const sessionId = useRef("");
  const liveOn = useRef(false);
  /** Sends the pieces while recording; null when the server could not be reached at the start (sent at the end). */
  const sender = useRef<LiveSender | null>(null);
  const [live, setLive] = useState<LiveState | null>(null);
  const [liveText, setLiveText] = useState("");
  const [liveOff, setLiveOff] = useState("");
  const [open, setOpen] = useState<OpenSession[]>([]);
  const [asking, setAsking] = useState("");
  const clipRec = useRef<MediaRecorder | null>(null);
  const clipTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clipN = useRef(0);
  const clipsOn = useRef(false);
  const { mode } = useMode();

  // biome-ignore lint/correctness/useExhaustiveDependencies: release the microphone once, on leaving the page.
  useEffect(() => {
    // Ticked on the Scribe page already: keep it ticked here (the person can still untick it).
    const q = new URLSearchParams(window.location.search);
    if (q.get("consent") === "1") setConsent(true);
    setTemplate(q.get("template") ?? "");
    navigator.mediaDevices
      ?.enumerateDevices()
      .then((d) => setMics(d.filter((x) => x.kind === "audioinput")))
      .catch(() => {});
    loadOpen();
    const online = () => sender.current?.nudge();
    window.addEventListener("online", online);
    return () => {
      window.removeEventListener("online", online);
      stopClips();
      stopAll();
    };
  }, []);

  // Closing the tab mid-recording: the browser asks first. What already reached the server can still become a note.
  useEffect(() => {
    if (state !== "recording" && state !== "paused") return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [state]);

  function loadOpen() {
    api<{ sessions: OpenSession[] }>("/api/scribe/live")
      .then((r) => setOpen(r.sessions.filter((x) => x.id !== sessionId.current)))
      .catch(() => {});
  }

  /** The live rough transcript: a second recorder on the same microphone makes a short whole clip every 20 seconds. */
  function startClips(s: MediaStream, id: string, mime: string) {
    clipsOn.current = true;
    const cycle = () => {
      if (!clipsOn.current) return;
      const r = new MediaRecorder(s, mime ? { mimeType: mime, audioBitsPerSecond: 32_000 } : undefined);
      const parts: Blob[] = [];
      const t0 = Date.now();
      r.ondataavailable = (e) => e.data.size && parts.push(e.data);
      r.onstop = () => {
        const seconds = Math.max(1, Math.round((Date.now() - t0) / 1000));
        const n = clipN.current++;
        if (parts.length && seconds >= 3)
          fetch(`/api/scribe/live/${id}/preview?n=${n}&seconds=${seconds}`, {
            method: "POST",
            headers: { "content-type": "application/octet-stream" },
            body: new Blob(parts),
          })
            .then((x) => (x.ok ? x.json() : null))
            .then((b) => {
              if (!b) return;
              if (b.text) setLiveText((t) => `${t} ${b.text}`.trim());
              if (b.liveOff) {
                setLiveOff(b.liveOff);
                stopClips();
              }
            })
            .catch(() => {});
        if (clipsOn.current) cycle();
      };
      r.start();
      clipRec.current = r;
      clipTimer.current = setTimeout(() => r.state !== "inactive" && r.stop(), CLIP_SECONDS * 1000);
    };
    cycle();
  }

  function stopClips() {
    clipsOn.current = false;
    if (clipTimer.current) clearTimeout(clipTimer.current);
    const r = clipRec.current;
    clipRec.current = null;
    if (r && r.state !== "inactive") r.stop();
  }

  useEffect(() => {
    if (state !== "recording") return;
    const t = setInterval(() => setSecs((s) => s + 1), 1000);
    return () => clearInterval(t);
  }, [state]);

  function stopAll() {
    cancelAnimationFrame(raf.current);
    stream.current?.getTracks().forEach((t) => {
      t.stop();
    });
    audioCtx.current?.close().catch(() => {});
    stream.current = null;
    audioCtx.current = null;
  }

  async function start() {
    setErr("");
    try {
      const s = await navigator.mediaDevices.getUserMedia({
        audio: mic ? { deviceId: { exact: mic }, echoCancellation: true } : { echoCancellation: true },
      });
      stream.current = s;
      // Device labels are only readable after permission is granted.
      navigator.mediaDevices
        .enumerateDevices()
        .then((d) => setMics(d.filter((x) => x.kind === "audioinput")))
        .catch(() => {});
      const ctx = new AudioContext();
      audioCtx.current = ctx;
      const an = ctx.createAnalyser();
      an.fftSize = 512;
      ctx.createMediaStreamSource(s).connect(an);
      const buf = new Uint8Array(an.fftSize);
      const tick = () => {
        an.getByteTimeDomainData(buf);
        let peak = 0;
        for (const v of buf) peak = Math.max(peak, Math.abs(v - 128));
        setLevel(Math.min(100, Math.round((peak / 128) * 160)));
        raf.current = requestAnimationFrame(tick);
      };
      tick();
      const mime = pickMime();
      const r = new MediaRecorder(s, mime ? { mimeType: mime, audioBitsPerSecond: 64_000 } : undefined);
      chunks.current = [];
      sender.current = null;
      sessionId.current = "";
      setLive(null);
      setLiveText("");
      setLiveOff("");
      try {
        const made = await api<{ session: { id: string; liveTranscript: boolean; liveOff: string | null } }>(
          "/api/scribe/live",
          {
            method: "POST",
            json: {
              consent: true,
              mime: r.mimeType || mime || "audio/webm",
              title: title.trim() || undefined,
              template: template || undefined,
            },
          },
        );
        sessionId.current = made.session.id;
        sender.current = new LiveSender({ sessionId: made.session.id, onState: setLive });
        liveOn.current = made.session.liveTranscript;
        if (made.session.liveTranscript) startClips(s, made.session.id, mime);
      } catch (x) {
        // A refusal (trial over, consent) stops here; an unreachable server does not: record in this tab, send at the end.
        if ((x as { status?: number }).status) throw x;
      }
      r.ondataavailable = (e) => {
        if (!e.data.size) return;
        chunks.current.push(e.data);
        sender.current?.add(e.data);
      };
      r.start(5000);
      rec.current = r;
      setSecs(0);
      setState("recording");
    } catch (x) {
      stopClips();
      stopAll();
      setErr(
        (x as { status?: number }).status
          ? (x as Error).message
          : `The microphone could not be opened: ${(x as Error).message}`,
      );
    }
  }

  function pause() {
    if (!rec.current) return;
    if (state === "recording") {
      rec.current.pause();
      // Nothing said during a pause is recorded, sent or transcribed.
      stopClips();
      setState("paused");
    } else {
      rec.current.resume();
      if (liveOn.current && !liveOff && stream.current && sessionId.current)
        startClips(stream.current, sessionId.current, pickMime());
      setState("recording");
    }
  }

  async function send(file: File) {
    setState("sending");
    const fd = new FormData();
    fd.append("file", file);
    fd.append("consent", "yes");
    fd.append("source", "record");
    if (template) fd.append("template", template);
    if (title.trim()) fd.append("title", title.trim());
    try {
      await api("/api/scribe", { method: "POST", body: fd });
      pending.current = null;
      router.push("/ask/scribe");
    } catch (x) {
      // Keep the recording in this tab so it can be sent again.
      pending.current = file;
      setErr(`${(x as Error).message}. The recording is kept in this tab.`);
      setState("failed");
    }
  }

  async function finishLive() {
    const s = sender.current;
    if (!s) return;
    setState("sending");
    setErr("");
    try {
      await s.finish(60_000);
      sender.current = null;
      chunks.current = [];
      router.push("/ask/scribe");
    } catch (x) {
      // Every piece is still in this tab; the same button tries again.
      setErr((x as Error).message);
      setState("failed");
    }
  }

  async function finish() {
    const r = rec.current;
    if (!r) return;
    setState("sending");
    stopClips();
    await new Promise<void>((res) => {
      r.onstop = () => res();
      r.stop();
    });
    rec.current = null;
    stopAll();
    if (sender.current) return finishLive();
    const type = (r.mimeType || "audio/webm").split(";")[0]!;
    const ext = type.split("/")[1] === "mp4" ? "m4a" : (type.split("/")[1] ?? "webm");
    await send(new File([new Blob(chunks.current, { type })], `recording.${ext}`, { type }));
  }

  async function finishOpen(id: string) {
    setErr("");
    try {
      await api(`/api/scribe/live/${id}/finish`, { method: "POST", json: {} });
      router.push("/ask/scribe");
    } catch (x) {
      setErr((x as Error).message);
    }
  }

  async function discardOpen(id: string) {
    if (asking !== id) return setAsking(id);
    setAsking("");
    await api(`/api/scribe/live/${id}`, { method: "DELETE" }).catch(() => {});
    setOpen((o) => o.filter((x) => x.id !== id));
  }

  const recording = state === "recording" || state === "paused";
  const waiting = live ? live.made - live.sent : 0;

  return (
    <>
      <h1>Record</h1>
      <p className="note">Opened in the browser on this PC, tablet or phone · nothing to install</p>
      {!recording &&
        state !== "sending" &&
        open.map((o) => (
          <div className="card" key={o.id}>
            <b>A recording was left unfinished</b>
            <p className="note" style={{ margin: "4px 0 8px" }}>
              {o.title} · started {fmtDate(o.createdAt)} · about {fmt(o.received.length * 5)} reached the server. It is
              deleted after a day if nothing is done.
            </p>
            <div className="row">
              <button type="button" className="btn" disabled={!o.received.length} onClick={() => finishOpen(o.id)}>
                Write the note from what arrived
              </button>
              <button type="button" className="btn g" onClick={() => discardOpen(o.id)}>
                {asking === o.id ? "Yes, throw it away" : "Throw away"}
              </button>
            </div>
          </div>
        ))}
      <div className="card">
        <label htmlFor="record-consent" className="row" style={{ margin: 0, color: "var(--ink)" }}>
          <input
            id="record-consent"
            name="consent"
            type="checkbox"
            style={{ width: "auto", minHeight: 0 }}
            checked={consent}
            disabled={recording}
            onChange={(e) => setConsent(e.target.checked)}
          />
          <b>{consentFor(templateById(template || "meeting"))}</b>
        </label>
        <span className="note">
          Record stays greyed out until this is ticked; the consent is saved in the activity log.
        </span>
      </div>
      <label htmlFor="mic">Microphone</label>
      <select id="mic" name="mic" value={mic} disabled={recording} onChange={(e) => setMic(e.target.value)}>
        <option value="">Default microphone</option>
        {mics.map((m) => (
          <option key={m.deviceId} value={m.deviceId}>
            {m.label || "Microphone"}
          </option>
        ))}
      </select>
      <label htmlFor="title">Label (optional, no names needed)</label>
      <input id="title" name="title" value={title} maxLength={120} onChange={(e) => setTitle(e.target.value)} />
      <div className="kpis">
        <div className="kpi">
          <small>Recording</small>
          <strong className={recording ? "rd" : ""}>
            {state === "recording" ? "● " : ""}
            {fmt(secs)}
            {state === "paused" ? " · paused" : ""}
          </strong>
        </div>
        <div className="kpi">
          <small>Microphone level</small>
          <div className="meter">
            <b style={{ width: `${recording ? level : 0}%` }} />
          </div>
        </div>
        <div className="kpi">
          <small>Audio goes to</small>
          <strong>This workspace only</strong>
          <small>{mode === "saas" ? "transcribed on our server" : "transcribed on your office's server"}</small>
        </div>
      </div>
      {recording && (
        <p className="note" role="status">
          {live
            ? live.fatal
              ? `Saving to the server stopped: ${live.fatal} The recording continues in this tab.`
              : live.offline
                ? `Connection lost: recording continues in this tab and ${fmt(waiting * 5)} will be sent when it is back.`
                : `Saved to the server as you go (${fmt(live.sent * 5)} so far).`
            : "The server could not be reached: recording in this tab, sent when you stop. Keep this tab open."}
        </p>
      )}
      {recording && sender.current && (
        <div className="card" aria-live="polite">
          <small>Live transcript (rough; the note is written from the full recording)</small>
          <p style={{ margin: "6px 0 0", whiteSpace: "pre-wrap" }}>
            {liveOff || liveText || (liveOn.current ? "Listening…" : "The live transcript is off on this server.")}
          </p>
          {liveOff && liveText && <p className="note">{liveText}</p>}
        </div>
      )}
      {err && <p className="err">{err}</p>}
      <div className="row">
        {state === "failed" && sender.current && (
          <button type="button" className="btn" onClick={finishLive}>
            Try again
          </button>
        )}
        {state === "failed" && pending.current && (
          <button type="button" className="btn" onClick={() => pending.current && send(pending.current)}>
            Send the recording again
          </button>
        )}
        {!recording && state !== "sending" && !(state === "failed" && sender.current) && (
          <button type="button" className="btn" disabled={!consent} onClick={start}>
            Record
          </button>
        )}
        {recording && (
          <>
            <button type="button" className="btn" onClick={finish}>
              Stop and write the note
            </button>
            <button type="button" className="btn g" onClick={pause}>
              {state === "paused" ? "Resume" : "Pause"}
            </button>
          </>
        )}
        {state === "sending" && <span className="note">Sending the recording…</span>}
      </div>
      <p className="note" style={{ marginTop: 12 }}>
        The recording is sent to the server in small pieces while you record, so a closed tab or a dropped connection
        does not lose the meeting. Pause stops recording until you resume. The note is usually ready within a minute or
        two of stopping, in the Scribe list for you to approve.
      </p>
    </>
  );
}
