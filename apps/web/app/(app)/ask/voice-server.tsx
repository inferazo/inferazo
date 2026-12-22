"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, fmtDate } from "@/lib/client";
import { useMode, WhereItRuns } from "@/lib/mode-context";
import { isAdmin, ModelsTable, ServiceForm } from "../media/shared";

interface Clip {
  id: string;
  title: string;
  text: string;
  voice: string;
  modelName: string;
  speed: number;
  format: "mp3" | "wav";
  status: "running" | "ready" | "failed";
  error: string | null;
  createdAt: string;
  url: string | null;
}

/**
 * Text to speech on the office's own server (onprem, or Inferazo Cloud when the operator set a speech service):
 * the voice models it has and their licences, clips, cloning with consent, and the admin settings. Moved here from
 * the old /voice page.
 */
export function OnServerVoice() {
  const { mode } = useMode();
  const [d, setD] = useState<any>(null);
  const [me, setMe] = useState<any>(null);
  const [settings, setSettings] = useState<any>(null);
  const [err, setErr] = useState("");
  const [text, setText] = useState("");
  const [title, setTitle] = useState("");
  const [model, setModel] = useState("");
  const [voice, setVoice] = useState("");
  const [speed, setSpeed] = useState(1);
  const [format, setFormat] = useState<"mp3" | "wav">("mp3");
  const [busy, setBusy] = useState(false);
  const [clips, setClips] = useState<Clip[]>([]);
  const [clone, setClone] = useState({ name: "", speaker: "", consent: false, file: null as File | null, msg: "" });
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const load = useCallback(async () => {
    const [o, m] = await Promise.all([api("/api/voice"), api("/api/me")]);
    setD(o);
    setMe(m);
    setClips(o.clips);
    if (o.service?.models?.[0]) setModel((cur) => cur || o.service.models[0].id);
    if (o.service?.voices?.[0]) setVoice((cur) => cur || o.service.voices[0]);
    if (isAdmin(m)) setSettings(await api("/api/voice/settings"));
  }, []);
  useEffect(() => {
    load().catch((e) => setErr(e.message));
  }, [load]);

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
    }, 2000);
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, [clips]);

  async function generate() {
    setErr("");
    setBusy(true);
    try {
      const r = await api("/api/voice", { method: "POST", json: { text, title, voice, model, speed, format } });
      const fresh = await api(`/api/voice/items?ids=${r.id}`);
      setClips((cur) => [...fresh.clips, ...cur]);
    } catch (e) {
      setErr((e as Error).message);
    }
    setBusy(false);
  }

  async function doClone() {
    setClone((c) => ({ ...c, msg: "Cloning…" }));
    try {
      const fd = new FormData();
      fd.append("name", clone.name);
      fd.append("speaker", clone.speaker);
      fd.append("consent", clone.consent ? "yes" : "no");
      if (clone.file) fd.append("sample", clone.file);
      const r = await api("/api/voice/clone", { method: "POST", body: fd });
      setClone({ name: "", speaker: "", consent: false, file: null, msg: `Saved as voice ${r.voice}.` });
      await load();
      setVoice(r.voice);
    } catch (e) {
      setClone((c) => ({ ...c, msg: (e as Error).message }));
    }
  }

  if (!d) return <p className="note">{err || "Loading…"}</p>;
  const cat = d.catalog;

  const svc = d.service;
  return (
    <>
      <h2>Text to speech</h2>
      {mode === "onprem" ? (
        <WhereItRuns work="tts" />
      ) : (
        <p className="note">Spoken by Inferazo's own hosted speech service, with open models.</p>
      )}
      {err && <p className="err">{err}</p>}
      {!svc?.configured ? (
        <div className="card">
          <p>No speech service is set up on this server yet.</p>
          <p className="note">
            {isAdmin(me)
              ? "Point it at the office's Kokoro (or another OpenAI-compatible speech server) below."
              : "Ask an admin to set one up."}
          </p>
        </div>
      ) : svc.error ? (
        <p className="err">The speech service did not answer: {svc.error}</p>
      ) : (
        <div className="card">
          <label htmlFor="tts-text">Text</label>
          <textarea
            id="tts-text"
            rows={4}
            maxLength={4000}
            value={text}
            placeholder="Thank you for calling Harbor Legal. We're open Monday to Friday, 8:30 to 5:30."
            onChange={(e) => setText(e.target.value)}
          />
          <label htmlFor="tts-title">Name (optional)</label>
          <input
            id="tts-title"
            value={title}
            maxLength={80}
            placeholder="Phone greeting"
            onChange={(e) => setTitle(e.target.value)}
          />
          <span className="lbl">Model</span>
          <div className="opts">
            {svc.models.length === 0 && (
              <span className="note">None of our offered voice models is on the service.</span>
            )}
            {svc.models.map((m: any) => (
              <button
                key={m.id}
                type="button"
                className="opt"
                aria-pressed={model === m.id}
                onClick={() => setModel(m.id)}
              >
                {m.name}
              </button>
            ))}
          </div>
          <span className="lbl">Voice</span>
          <div className="opts">
            {svc.voices.length === 0 && <span className="note">The service lists no voices.</span>}
            {svc.voices.map((v: string) => (
              <button key={v} type="button" className="opt" aria-pressed={voice === v} onClick={() => setVoice(v)}>
                {v}
              </button>
            ))}
          </div>
          <span className="lbl">Speed</span>
          <div className="opts">
            {d.speeds.map((s: number) => (
              <button key={s} type="button" className="opt" aria-pressed={speed === s} onClick={() => setSpeed(s)}>
                {s.toFixed(1)}×
              </button>
            ))}
          </div>
          <span className="lbl">File</span>
          <div className="opts">
            {(["mp3", "wav"] as const).map((f) => (
              <button key={f} type="button" className="opt" aria-pressed={format === f} onClick={() => setFormat(f)}>
                {f.toUpperCase()}
              </button>
            ))}
          </div>
          <div className="row" style={{ marginTop: 14 }}>
            <button
              type="button"
              className="btn"
              disabled={busy || !text.trim() || !model || !voice}
              onClick={generate}
            >
              {busy ? "Starting…" : "Generate"}
            </button>
          </div>
        </div>
      )}

      <h3>Clips</h3>
      {clips.length === 0 ? (
        <p className="note">Nothing made yet.</p>
      ) : (
        clips.map((c) => (
          <div
            className="row"
            key={c.id}
            style={{ justifyContent: "space-between", borderBottom: "1px solid var(--ln)", padding: "10px 0" }}
          >
            <div>
              <b>{c.title}</b>{" "}
              <span className="note">
                {fmtDate(c.createdAt)} · {c.voice} · {c.modelName} · {Number(c.speed).toFixed(1)}×
              </span>
              {c.url && (
                // biome-ignore lint/a11y/useMediaCaption: the clip's text is shown with it
                <audio src={c.url} controls preload="none" style={{ display: "block", marginTop: 6 }} />
              )}
              {c.status === "failed" && <div className="rd">{c.error ?? "Failed"}</div>}
            </div>
            <div className="row">
              {c.status === "running" && <span className="pill am">Making…</span>}
              {c.url && (
                <a className="btn g small" href={`${c.url}?download=1`}>
                  Download {c.format.toUpperCase()}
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

      {svc?.configured && isAdmin(me) && (
        <div className="card" style={{ marginTop: 18 }}>
          <h3>Clone a voice</h3>
          {!svc.cloning ? (
            <p className="note">
              Not available: this speech service does not clone voices. Qwen3-TTS, Chatterbox or CosyVoice can; an admin
              marks the service as able to clone in the settings below.
            </p>
          ) : (
            <>
              <p className="note">
                Cloning a person's voice needs their consent. Ticking the box records who agreed, and when, in the
                Activity log.
              </p>
              <label htmlFor="cl-name">Voice name</label>
              <input id="cl-name" value={clone.name} onChange={(e) => setClone({ ...clone, name: e.target.value })} />
              <label htmlFor="cl-speaker">Whose voice</label>
              <input
                id="cl-speaker"
                value={clone.speaker}
                onChange={(e) => setClone({ ...clone, speaker: e.target.value })}
              />
              <label htmlFor="cl-file">A short recording (about 10 seconds)</label>
              <input
                id="cl-file"
                type="file"
                accept="audio/*"
                onChange={(e) => setClone({ ...clone, file: e.target.files?.[0] ?? null })}
              />
              <label className="check">
                <input
                  type="checkbox"
                  checked={clone.consent}
                  onChange={(e) => setClone({ ...clone, consent: e.target.checked })}
                />{" "}
                The speaker agreed to have their voice cloned for the office's use
              </label>
              <button
                type="button"
                className="btn"
                style={{ marginTop: 10 }}
                disabled={!clone.name || !clone.speaker || !clone.file || !clone.consent}
                onClick={doClone}
              >
                Clone
              </button>
              {clone.msg && <p className="note">{clone.msg}</p>}
            </>
          )}
        </div>
      )}

      <h3>Voice models on this server</h3>
      <ModelsTable
        offered={cat.offered}
        notOffered={cat.notOffered}
        installed={(svc?.models ?? []).map((m: any) => m.id)}
      />
      <p className="note">Cloning a person's voice needs their recorded consent, kept in the activity log.</p>

      {isAdmin(me) && settings && (
        <>
          <h3>Settings (admins)</h3>
          {settings.editable ? (
            <ServiceForm
              title="Speech service"
              hint="Any server with the OpenAI speech API (POST /audio/speech), e.g. Kokoro-FastAPI. Include /v1 in the address."
              kinds={[{ value: "openai-speech", label: "OpenAI-compatible speech API" }]}
              current={settings.speech}
              cloning
              save={async (v) => {
                setSettings(await api("/api/voice/settings", { method: "PUT", json: { speech: v } }));
                await load();
              }}
              test={() => api("/api/voice/settings/test", { method: "POST" })}
            />
          ) : (
            <p className="note">app.inferazo.com uses Inferazo's own speech service.</p>
          )}
        </>
      )}
    </>
  );
}
