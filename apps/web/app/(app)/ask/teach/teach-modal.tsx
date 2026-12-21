"use client";
import "./teach.css";
import { parseSkillMd } from "@inferazo/desk/playbooks";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "@/lib/client";

interface TeachStep {
  n: number;
  summary: string;
  url: string | null;
  thumb: string | null;
}
interface TeachDetail {
  id: string;
  status: string;
  title: string;
  startUrl: string | null;
  narration: string;
  draft: string | null;
  draftNote: string | null;
  skillId: string | null;
  steps: TeachStep[];
  recording: string | null;
  error: string | null;
  secondsLeft: number;
}
type View = { url: string; interactive: boolean; runner: string };

const DEMO_START = "http://demo.inferazo.test/";

/** What the draft says, read back from the SKILL.md as the person edits it (or why it cannot be read). */
function summary(
  md: string,
): { ok: true; title: string; inputs: string[]; steps: number; sends: boolean } | { ok: false; why: string } {
  try {
    const d = parseSkillMd(md);
    const steps = (/## Steps\n([\s\S]*?)(\n## |$)/.exec(d.body)?.[1] ?? "")
      .split("\n")
      .filter((l) => /^\d+\./.test(l)).length;
    return {
      ok: true,
      title: d.title,
      inputs: d.inputs.map((i) => i.name),
      steps,
      sends: d.allowed === "approve_sends",
    };
  } catch (e) {
    return { ok: false, why: (e as Error).message };
  }
}

/**
 * Teach a task: the person does the task on the bot's live computer while we record it (screen, the steps they
 * click and type, their words), then reviews the draft skill the model wrote from it and saves it for the bot.
 */
export function TeachModal({
  botId,
  botName,
  onClose,
  onSaved,
}: {
  botId: string;
  botName: string;
  onClose: () => void;
  onSaved?: (skillId: string) => void;
}) {
  const [title, setTitle] = useState("");
  const [startUrl, setStartUrl] = useState(DEMO_START);
  const [id, setId] = useState<string | null>(null);
  const [view, setView] = useState<View | null>(null);
  const [d, setD] = useState<TeachDetail | null>(null);
  const [narration, setNarration] = useState("");
  const [md, setMd] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState("");
  const [rec, setRec] = useState<MediaRecorder | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const closeBtn = useRef<HTMLButtonElement>(null);
  const narrationTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const load = useCallback(async () => {
    if (!id) return;
    const r = await api<TeachDetail>(`/api/teach/${id}`);
    setD(r);
    if (r.draft && !md) setMd(r.draft);
  }, [id, md]);

  useEffect(() => {
    closeBtn.current?.focus();
    const esc = (e: KeyboardEvent) => e.key === "Escape" && !id && onClose();
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, [id, onClose]);

  useEffect(() => {
    if (!id) return;
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      try {
        await load();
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
  }, [id, load]);

  async function act(key: string, fn: () => Promise<unknown>) {
    setErr("");
    setBusy(key);
    try {
      await fn();
    } catch (e) {
      setErr((e as Error).message);
    }
    setBusy("");
  }

  const start = () =>
    act("start", async () => {
      const r = await api<{ id: string } & View>("/api/teach", { method: "POST", json: { botId, title, startUrl } });
      setView({ url: r.url, interactive: r.interactive, runner: r.runner });
      setId(r.id);
    });

  const saveNarration = (v: string) => {
    setNarration(v);
    clearTimeout(narrationTimer.current);
    if (id)
      narrationTimer.current = setTimeout(
        () => api(`/api/teach/${id}`, { method: "PATCH", json: { narration: v } }).catch(() => {}),
        800,
      );
  };

  async function toggleMic() {
    if (rec) {
      rec.stop();
      setRec(null);
      return;
    }
    setErr("");
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const r = new MediaRecorder(stream);
      const parts: Blob[] = [];
      r.ondataavailable = (e) => parts.push(e.data);
      r.onstop = async () => {
        for (const t of stream.getTracks()) t.stop();
        const fd = new FormData();
        fd.append("file", new File(parts, "narration.webm", { type: r.mimeType || "audio/webm" }));
        await act("mic", async () => {
          const out = await api<{ narration: string }>(`/api/teach/${id}/narration`, { method: "POST", body: fd });
          setNarration(out.narration);
        });
      };
      r.start();
      setRec(r);
    } catch {
      setErr("The microphone is not available here: type your explanation instead.");
    }
  }

  const finish = () =>
    act("finish", async () => {
      clearTimeout(narrationTimer.current);
      const r = await api<TeachDetail>(`/api/teach/${id}/finish`, { method: "POST", json: { narration, title } });
      setD(r);
      setMd(r.draft ?? "");
    });

  const save = () =>
    act("save", async () => {
      const s = await api<{ id: string }>("/api/skills", {
        method: "POST",
        json: { skillMd: md, botId, sessionId: id },
      });
      setSaved(s.id);
      onSaved?.(s.id);
    });

  const phase = !id
    ? "setup"
    : d?.status === "teaching" || !d
      ? "teaching"
      : d.status === "drafting"
        ? "drafting"
        : d.draft
          ? "review"
          : "ended";
  const sum = md ? summary(md) : null;
  const thumb = [...(d?.steps ?? [])].reverse().find((s) => s.thumb)?.thumb;

  return (
    <div className="tm-bg">
      <button
        type="button"
        className="tm-scrim"
        aria-label="Close"
        tabIndex={-1}
        onClick={phase === "setup" ? onClose : undefined}
      />
      <div
        className={`tm${phase === "setup" ? " small" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-label={`Teach ${botName} a task`}
      >
        <div className="tm-head">
          <div>
            <h3 style={{ margin: 0 }}>Teach {botName} a task</h3>
            <span className="note">
              {phase === "setup" &&
                "Show the bot how you do it on its computer. It writes a skill from what you do and say."}
              {phase === "teaching" &&
                `Recording: do the task on the screen as you normally would, and explain it on the right.${d?.secondsLeft ? ` ${Math.floor(d.secondsLeft / 60)} min left.` : ""}`}
              {phase === "drafting" && "Writing the draft skill from what you did…"}
              {phase === "review" && (saved ? "Saved as a skill." : "Check the draft, change anything, then save it.")}
              {phase === "ended" && (d?.error ?? "This teaching session ended.")}
            </span>
          </div>
          <div className="row" style={{ gap: 6 }}>
            {phase === "teaching" && (
              <>
                <button type="button" className="btn" disabled={busy !== "" || !d?.steps.length} onClick={finish}>
                  {busy === "finish" ? "Writing the draft…" : "Finish and write the skill"}
                </button>
                <button
                  type="button"
                  className="btn g"
                  disabled={busy !== ""}
                  onClick={() => act("stop", () => api(`/api/computer-sessions/${id}/stop`, { method: "POST" }))}
                >
                  Cancel
                </button>
              </>
            )}
            <button
              ref={closeBtn}
              type="button"
              className="icon-btn"
              aria-label="Close"
              disabled={phase === "teaching" || phase === "drafting"}
              onClick={onClose}
            >
              ✕
            </button>
          </div>
        </div>
        {err && <p className="err">{err}</p>}

        {phase === "setup" && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              start();
            }}
          >
            <label className="tm-field">
              <span>What is the task called?</span>
              <input
                value={title}
                maxLength={120}
                placeholder="e.g. Look up an invoice"
                onChange={(e) => setTitle(e.target.value)}
              />
            </label>
            <label className="tm-field">
              <span>Start at</span>
              <input value={startUrl} onChange={(e) => setStartUrl(e.target.value)} />
              <span className="note">One of the sites the computer may open (Settings → Bot's computer).</span>
            </label>
            <p className="note">
              You get the mouse and keyboard of {botName}'s computer. We record the screen, what you click and type and
              the pages you open. What you type into password fields is never recorded.
            </p>
            <button type="submit" className="btn" disabled={busy !== ""}>
              {busy === "start" ? "Starting the computer…" : "Start teaching"}
            </button>
          </form>
        )}

        {(phase === "teaching" || phase === "drafting") && (
          <div className="tm-body">
            <div>
              {phase === "drafting" ? (
                <div className="tm-screen" style={{ display: "grid", placeItems: "center", color: "#ccc" }}>
                  <p>The computer is closed. Writing the draft skill from your steps…</p>
                </div>
              ) : view && view.runner !== "fake" ? (
                <iframe className="tm-screen" title={`${botName}'s screen`} src={view.url} />
              ) : (
                <div className="tm-screen" style={{ display: "grid", placeItems: "center", color: "#ccc" }}>
                  {thumb ? (
                    // biome-ignore lint/performance/noImgElement: a data: screenshot, not a static asset
                    <img alt="The screen" src={`data:image/jpeg;base64,${thumb}`} style={{ width: "100%" }} />
                  ) : (
                    <p>Waking up the computer…</p>
                  )}
                </div>
              )}
              <p className="note" style={{ marginTop: 6 }}>
                You have the mouse and keyboard. The bot does nothing while you teach.
              </p>
            </div>
            <aside className="tm-side" aria-label="Recorded steps">
              <b>Recorded steps ({d?.steps.length ?? 0})</b>
              {!d?.steps.length && <p className="note">Click and type on the screen: each step shows here.</p>}
              <ol className="tm-steps">
                {[...(d?.steps ?? [])].reverse().map((s) => (
                  <li key={s.n}>
                    <span className="note">{s.n}.</span>
                    <span>
                      {s.summary}
                      {s.url && <span className="tm-sub">{s.url}</span>}
                    </span>
                  </li>
                ))}
              </ol>
              <label className="tm-field">
                <span>
                  <b>Explain it</b> <span className="note">(why, what to check, what not to do)</span>
                </span>
                <textarea
                  rows={5}
                  value={narration}
                  disabled={phase !== "teaching"}
                  placeholder="e.g. We look invoices up by number. Check the supplier matches. Never mark one paid."
                  onChange={(e) => saveNarration(e.target.value)}
                />
              </label>
              <button
                type="button"
                className="btn g"
                disabled={phase !== "teaching" || busy === "mic"}
                onClick={toggleMic}
              >
                {rec ? "Stop and add what I said" : busy === "mic" ? "Writing down what you said…" : "Explain it aloud"}
              </button>
            </aside>
          </div>
        )}

        {phase === "review" && (
          <div className="tm-body">
            <div>
              {d?.draftNote && <p className="am">{d.draftNote}</p>}
              <label className="tm-field">
                <span>
                  <b>Draft skill</b>{" "}
                  <span className="note">(SKILL.md: change the steps, inputs, checks and what not to do)</span>
                </span>
                <textarea
                  className="tm-md"
                  value={md}
                  readOnly={!!saved}
                  onChange={(e) => setMd(e.target.value)}
                  spellCheck={false}
                />
              </label>
              {!saved ? (
                <button type="button" className="btn" disabled={busy !== "" || !sum?.ok} onClick={save}>
                  {busy === "save" ? "Saving…" : `Save as ${botName}'s skill`}
                </button>
              ) : (
                <p>
                  Saved. Run it from the bot's <b>Skills</b> list (in its chat, or Settings → Bot's computer).
                </p>
              )}
            </div>
            <aside className="tm-side">
              {sum?.ok ? (
                <>
                  <b>{sum.title}</b>
                  <span className="note">
                    {sum.steps} steps · inputs: {sum.inputs.length ? sum.inputs.join(", ") : "none"} ·{" "}
                    {sum.sends ? "sends something (a person approves each time)" : "only reads"}
                  </span>
                </>
              ) : (
                sum && <p className="err">{sum.why}</p>
              )}
              <b>What you did ({d?.steps.length ?? 0} steps)</b>
              <ol className="tm-steps">
                {(d?.steps ?? []).map((s) => (
                  <li key={s.n}>
                    <span className="note">{s.n}.</span>
                    <span>{s.summary}</span>
                  </li>
                ))}
              </ol>
              {d?.recording && (
                <a href={d.recording} target="_blank" rel="noreferrer">
                  Watch the recording
                </a>
              )}
            </aside>
          </div>
        )}
      </div>
    </div>
  );
}
