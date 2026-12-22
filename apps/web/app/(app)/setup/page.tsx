"use client";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { api } from "@/lib/client";
import { RunResults } from "../report/run-results";

const STEPS = ["Hardware", "Model", "Packs", "Test"];
const pill = (s: string) => (s === "pass" ? "ok" : s === "warn" ? "am" : "rd");

function Packs() {
  const [packs, setPacks] = useState<any[] | null>(null);
  const [missing, setMissing] = useState(false);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState("");
  const load = useCallback(async () => {
    try {
      setPacks((await api("/api/packs")).packs);
    } catch (e) {
      if ((e as { status?: number }).status === 404) setMissing(true);
      else setErr((e as Error).message);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  if (missing)
    return (
      <p>
        Choose packs on the <Link href="/packs">Packs</Link> page.
      </p>
    );
  if (!packs) return <p className="note">{err || "Loading packs…"}</p>;
  return (
    <>
      {err && <p className="err">{err}</p>}
      {packs.some((p) => /\bSOAP\b/.test(`${p.name} ${p.description}`)) && (
        <p className="note">
          A SOAP note is the usual layout for a clinic visit note: Subjective (what the patient says), Objective (what
          is measured), Assessment and Plan.
        </p>
      )}
      {packs.map((p) => (
        <div className="line" key={p.id}>
          <div>
            <b>{p.name}</b> <span className="note">{p.description}</span>
          </div>
          <button
            type="button"
            className={p.installed ? "btn g small" : "btn small"}
            disabled={busy !== ""}
            onClick={async () => {
              setErr("");
              setBusy(p.id);
              try {
                await api(`/api/packs/${p.id}`, { method: p.installed ? "DELETE" : "POST" });
              } catch (e) {
                setErr((e as Error).message);
              }
              setBusy("");
              await load();
            }}
          >
            {busy === p.id ? "…" : p.installed ? "On · switch off" : "Switch on"}
          </button>
        </div>
      ))}
    </>
  );
}

function TestStep() {
  const [run, setRun] = useState<any>(null);
  const [err, setErr] = useState("");
  const load = useCallback(async () => {
    const r = await api("/api/report/runs");
    setRun(r.runs[0] ?? null);
  }, []);
  useEffect(() => {
    load().catch((e) => setErr(e.message));
  }, [load]);
  useEffect(() => {
    if (run?.status !== "running") return;
    const t = setInterval(() => load().catch(() => {}), 2000);
    return () => clearInterval(t);
  }, [run?.status, load]);
  return (
    <>
      <p className="note">
        Runs the acceptance test on this server: it reads sample invoices, answers questions about sample documents with
        their sources, refuses when the documents don't say, ignores hidden instructions planted in documents, checks
        how many people can ask at once, and tests a backup. It takes a few minutes on a GPU server and uses none of the
        office's data.
      </p>
      {err && <p className="err">{err}</p>}
      {run && <RunResults run={run} />}
      <div className="row" style={{ marginTop: 14 }}>
        <button
          type="button"
          className="btn"
          disabled={run?.status === "running"}
          onClick={async () => {
            setErr("");
            try {
              await api("/api/report/runs", { method: "POST" });
              await load();
            } catch (e) {
              setErr((e as Error).message);
            }
          }}
        >
          {run?.status === "running" ? "Running…" : run ? "Run again" : "Start the test"}
        </button>
        {run && run.status !== "running" && (
          <Link className="btn g" href="/report">
            See the report
          </Link>
        )}
        <Link className="btn g" href="/status">
          Go to status
        </Link>
      </div>
    </>
  );
}

/** Setup wizard (S.setup): hardware check, model choice, packs, acceptance test. */
export default function Setup() {
  const [d, setD] = useState<any>(null);
  const [step, setStep] = useState(1);
  const [people, setPeople] = useState(8);
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");

  const load = useCallback(async () => {
    const r = await api("/api/setup");
    setD(r);
    setPeople(r.state.peopleAtOnce ?? 8);
    return r;
  }, []);
  useEffect(() => {
    load()
      .then((r) => setStep(r.state.step ?? 1))
      .catch((e) => setErr(e.message));
  }, [load]);

  async function patch(body: Record<string, unknown>) {
    setErr("");
    setMsg("");
    try {
      await api("/api/setup", { method: "PATCH", json: body });
      await load();
      return true;
    } catch (e) {
      setErr((e as Error).message);
      return false;
    }
  }
  async function go(n: number) {
    setStep(n);
    await patch({ step: n });
  }

  if (!d) return <p className="note">{err || "Loading…"}</p>;
  const saas = d.mode === "saas";
  const hw = d.hardware;
  const gpu = hw?.gpus?.[0];

  return (
    <>
      <h1>Set up {saas ? "your workspace" : "this server"}</h1>
      <p className="note">
        Step {step} of 4: {STEPS[step - 1]?.toLowerCase()}
      </p>
      <nav className="opts" aria-label="Steps">
        {STEPS.map((s, i) => (
          <button key={s} type="button" className="opt" aria-pressed={step === i + 1} onClick={() => go(i + 1)}>
            {i + 1} {s}
          </button>
        ))}
      </nav>
      {err && <p className="err">{err}</p>}
      {msg && <p className="ok">{msg}</p>}

      {step === 1 &&
        (saas ? (
          <div className="card">
            <p>
              On app.inferazo.com there is no hardware to check. Answers come from open models through OpenRouter's
              zero-data-retention providers, which agree not to store or train on what you send.
            </p>
            <p className="note">On your own server this step finds the GPU, memory and disk, and checks the drivers.</p>
            <button type="button" className="btn" onClick={() => go(2)}>
              Continue
            </button>
          </div>
        ) : (
          <>
            <div className="kpis">
              <div className="kpi">
                <small>Graphics card (GPU)</small>
                <strong>{gpu ? `${hw.gpus.length}× ${gpu.name}` : "None"}</strong>
                {gpu && <small>{Math.round(gpu.memoryTotalMb / 1024)} GB</small>}
              </div>
              <div className="kpi">
                <small>Memory</small>
                <strong>{Math.round(hw.ramTotalMb / 1024)} GB</strong>
              </div>
              <div className="kpi">
                <small>Free disk</small>
                <strong>{hw.diskFreeGb === null ? "—" : `${hw.diskFreeGb} GB`}</strong>
              </div>
              <div className="kpi">
                <small>Processor</small>
                <strong>{hw.cpus} cores</strong>
              </div>
            </div>
            {d.checks.map((c: any) => (
              <div className="line" key={c.label}>
                <div>
                  <b>{c.label}</b> <span className="note">{c.value}</span>
                </div>
                <span className={`pill ${pill(c.status)}`}>
                  {c.status === "pass" ? "Pass" : c.status === "warn" ? "Check" : "Fail"}
                </span>
              </div>
            ))}
            <button type="button" className="btn" style={{ marginTop: 16 }} onClick={() => go(2)}>
              Continue
            </button>
          </>
        ))}

      {step === 2 && (
        <>
          {!saas && (
            <div className="card">
              <label htmlFor="people">People asking at once (about a third of the team)</label>
              <div className="row">
                <input
                  id="people"
                  name="peopleAtOnce"
                  type="number"
                  min={1}
                  max={500}
                  value={people}
                  style={{ maxWidth: 140 }}
                  onChange={(e) => setPeople(Number(e.target.value))}
                />
                <button type="button" className="btn g" onClick={() => patch({ peopleAtOnce: people })}>
                  Update the advice
                </button>
              </div>
              <p className="note">
                What we measured: an RTX 4090 serves 1 to 3 people at once, an RTX 5090 3 to 10, one 48 GB card (RTX
                6000 Ada, L40S or A40) 10 to 30, and an H100 30 to 100.
              </p>
            </div>
          )}
          {d.models.map((m: any) => {
            const chosen = d.current === m.id;
            return (
              <div className="line" key={m.id}>
                <div style={{ flex: 1 }}>
                  <b>
                    {m.recommended ? "Recommended: " : ""}
                    {m.name}
                  </b>
                  <br />
                  <span className="note">
                    {m.evidence} {m.fits ? "" : `Not on this server: ${m.why}.`}
                  </span>
                  {m.recommended && m.reason && (
                    <>
                      <br />
                      <span className="note ok">{m.reason}</span>
                    </>
                  )}
                </div>
                {m.fits ? (
                  <button
                    type="button"
                    className={chosen ? "btn small" : "btn g small"}
                    disabled={chosen}
                    onClick={async () => {
                      if (await patch({ model: m.id })) setMsg(`${m.name} chosen`);
                    }}
                  >
                    {chosen ? "Chosen" : m.bestFor ? `Use: best for ${m.bestFor}` : "Use"}
                  </button>
                ) : (
                  <span className="pill">Needs a bigger GPU</span>
                )}
              </div>
            );
          })}
          {!saas && (
            <p className="note" style={{ marginTop: 10 }}>
              The installer loads the chosen model on this server, and Ask uses it.
              {d.localModel ? ` The model loaded now is ${d.localModel}.` : ""}
            </p>
          )}
          <div className="row" style={{ marginTop: 16 }}>
            <button type="button" className="btn" onClick={() => go(3)}>
              Continue
            </button>
            <Link className="btn g" href="/settings/models">
              Model sources
            </Link>
          </div>
        </>
      )}

      {step === 3 && (
        <>
          <p className="note">Pick what this office will use. Each pack is tested in step 4 before staff rely on it.</p>
          <Packs />
          <button type="button" className="btn" style={{ marginTop: 16 }} onClick={() => go(4)}>
            Continue
          </button>
        </>
      )}

      {step === 4 && (
        <>
          <TestStep />
          {!d.state.completedAt && (
            <button type="button" className="btn g" style={{ marginTop: 12 }} onClick={() => patch({ done: true })}>
              Mark setup as done
            </button>
          )}
          {d.state.completedAt && <p className="ok">Setup marked done.</p>}
        </>
      )}
    </>
  );
}
