"use client";
import { useCallback, useEffect, useState } from "react";
import { api, fmtDate, plural } from "@/lib/client";
import { askConfirm } from "@/lib/in-page-dialog";

function size(b: number | null | undefined): string {
  if (!b && b !== 0) return "—";
  if (b < 1e6) return `${(b / 1e3).toFixed(1)} KB`;
  if (b < 1e9) return `${(b / 1e6).toFixed(1)} MB`;
  return `${(b / 1e9).toFixed(1)} GB`;
}

const HOURS = [...Array(24).keys()];

function download(name: string, text: string) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type: "application/x-pem-file" }));
  a.download = name;
  a.click();
  URL.revokeObjectURL(a.href);
}

/** Backups (S.backups): encrypted to a key only the admins hold; restore tests check every checksum. */
export default function Backups() {
  const [d, setD] = useState<any>(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState("");
  const [newKey, setNewKey] = useState<{ keyId: string; privateKeyPem: string } | null>(null);
  const [restoreFor, setRestoreFor] = useState<string | null>(null);
  const [pem, setPem] = useState("");
  const [msg, setMsg] = useState("");
  const [hour, setHour] = useState<string>("");
  const [keep, setKeep] = useState(30);

  const load = useCallback(async () => {
    const r = await api("/api/backups");
    setD(r);
    setHour(r.config.hour === null ? "" : String(r.config.hour));
    setKeep(r.config.keep);
  }, []);
  useEffect(() => {
    load().catch((e) => setErr(e.message));
  }, [load]);

  async function act(name: string, fn: () => Promise<void>) {
    setErr("");
    setMsg("");
    setBusy(name);
    try {
      await fn();
    } catch (e) {
      setErr((e as Error).message);
    }
    setBusy("");
    await load().catch(() => {});
  }

  if (!d) return <p className="note">{err || "Loading…"}</p>;
  const saas = d.mode === "saas";
  const backups = d.runs.filter((r: any) => r.kind === "backup");
  const latest = backups.find((r: any) => r.status === "ok");

  return (
    <>
      <h1>Backups</h1>
      <p className="note">
        {saas
          ? "Inferazo backs up the server behind app.inferazo.com. Here you can also make your own encrypted export of this workspace; only your key opens it. The last 3 are kept."
          : d.config.hour === null
            ? `Backups go to ${d.config.target}, encrypted with a key only your admins hold. No nightly schedule yet.`
            : `Nightly at ${String(d.config.hour).padStart(2, "0")}:00 to ${d.config.target}, encrypted with a key only your admins hold.`}
      </p>
      {err && <p className="err">{err}</p>}
      {msg && <p className="ok">{msg}</p>}

      {newKey && (
        <div className="card" style={{ borderColor: "var(--am)" }}>
          <h3>Save this key now</h3>
          <p className="note">
            This is the only time the server shows it. It is not stored here: without it nobody, us included, can open
            the backups. Keep a copy in the office safe or password manager; you need it to restore.
          </p>
          <pre className="key">{newKey.privateKeyPem}</pre>
          <div className="row">
            <button
              type="button"
              className="btn"
              onClick={() => download(`inferazo-backup-key-${newKey.keyId}.pem`, newKey.privateKeyPem)}
            >
              Download the key
            </button>
            <button type="button" className="btn g" onClick={() => setNewKey(null)}>
              I saved it
            </button>
          </div>
        </div>
      )}

      {!d.config.hasKey && !newKey ? (
        <div className="card">
          <h3>First, make the backup key</h3>
          <p className="note">
            The server keeps only the public half, so backups can run at night without anyone, yet only the admins'
            private key opens them.
          </p>
          <button
            type="button"
            className="btn"
            disabled={busy !== ""}
            onClick={() =>
              act("key", async () => {
                setNewKey(await api("/api/backups/key", { method: "POST", json: {} }));
              })
            }
          >
            Make the backup key
          </button>
        </div>
      ) : (
        <>
          <div className="kpis">
            <div className="kpi">
              <small>Last backup</small>
              <strong className={d.lastBackup ? "ok" : "am"}>
                {d.lastBackup ? fmtDate(d.lastBackup.at) : "None yet"}
              </strong>
            </div>
            <div className="kpi">
              <small>Size</small>
              <strong>{size(d.lastBackup?.sizeBytes)}</strong>
            </div>
            <div className="kpi">
              <small>Kept</small>
              <strong>
                {d.kept} of {d.config.keep}
              </strong>
              <small>{saas ? "exports" : "nights"}</small>
            </div>
            <div className="kpi">
              <small>Last restore test</small>
              <strong>{d.lastRestore ? fmtDate(d.lastRestore.at) : "Never"}</strong>
              {d.lastRestore && (
                <small className={d.lastRestore.ok ? "ok" : "rd"}>{d.lastRestore.ok ? "passed" : "failed"}</small>
              )}
            </div>
          </div>
          <div className="line">
            <div>
              <b>Documents and their files</b> <span className="note">every upload, invoice, picture and clip</span>
            </div>
            <span className="pill ok">Backed up</span>
          </div>
          <div className="line">
            <div>
              <b>Chats, notes, settings, users' roles, connectors</b>{" "}
              <span className="note">every row of this workspace; connector keys stay encrypted inside</span>
            </div>
            <span className="pill ok">Backed up</span>
          </div>
          <div className="line">
            <div>
              <b>Search index</b> <span className="note">rebuilt from the documents after a restore</span>
            </div>
            <span className="pill">Skipped</span>
          </div>
          <div className="line">
            <div>
              <b>Models</b> <span className="note">re-downloaded from the signed recipe bundle, not backed up</span>
            </div>
            <span className="pill">Skipped</span>
          </div>
          <div className="row" style={{ marginTop: 16 }}>
            <button
              type="button"
              className="btn"
              disabled={busy !== ""}
              onClick={() =>
                act("now", async () => {
                  const r = await api("/api/backups", { method: "POST" });
                  setMsg(`Backed up: ${size(r.sizeBytes)}`);
                })
              }
            >
              {busy === "now" ? "Backing up…" : saas ? "Make an export now" : "Back up now"}
            </button>
            <button
              type="button"
              className="btn g"
              disabled={!latest || busy !== ""}
              onClick={() => setRestoreFor(latest?.id ?? null)}
            >
              Test a restore
            </button>
          </div>
          {restoreFor && (
            <div className="card">
              <h3>Test a restore of the {fmtDate(backups.find((b: any) => b.id === restoreFor)?.createdAt)} backup</h3>
              <p className="note">
                Paste the backup key. The server opens the backup in a scratch folder, checks every table and file
                against its checksums, then deletes the scratch copy. Live data is not touched, and the key is not kept.
              </p>
              <label htmlFor="pem">Backup key (the .pem file)</label>
              <textarea
                id="pem"
                name="privateKey"
                rows={5}
                value={pem}
                onChange={(e) => setPem(e.target.value)}
                placeholder="-----BEGIN PRIVATE KEY-----"
              />
              <div className="row" style={{ marginTop: 10 }}>
                <input
                  id="pem-file"
                  name="keyFile"
                  type="file"
                  accept=".pem,.key,text/plain"
                  aria-label="Load the key file"
                  style={{ maxWidth: 320 }}
                  onChange={async (e) => setPem((await e.target.files?.[0]?.text()) ?? "")}
                />
                <button
                  type="button"
                  className="btn"
                  disabled={!pem || busy !== ""}
                  onClick={() =>
                    act("restore", async () => {
                      const r = await api(`/api/backups/${restoreFor}/restore-test`, {
                        method: "POST",
                        json: { privateKey: pem },
                      });
                      setPem("");
                      setRestoreFor(null);
                      if (r.ok)
                        setMsg(
                          `Restore test passed: ${plural(r.tables, "table")}, ${plural(r.rows, "row")}, ${plural(r.files, "file")}.`,
                        );
                      else setErr(`Restore test failed: ${r.problems.join("; ")}`);
                    })
                  }
                >
                  {busy === "restore" ? "Checking…" : "Run the restore test"}
                </button>
                <button type="button" className="btn g" onClick={() => setRestoreFor(null)}>
                  Cancel
                </button>
              </div>
            </div>
          )}

          {!saas && (
            <div className="card">
              <h3>Schedule</h3>
              <div className="row">
                <div style={{ flex: 1, minWidth: 180 }}>
                  <label htmlFor="hour">Nightly backup at</label>
                  <select id="hour" name="hour" value={hour} onChange={(e) => setHour(e.target.value)}>
                    <option value="">Off</option>
                    {HOURS.map((h) => (
                      <option key={h} value={h}>
                        {String(h).padStart(2, "0")}:00
                      </option>
                    ))}
                  </select>
                </div>
                <div style={{ flex: 1, minWidth: 180 }}>
                  <label htmlFor="keep">Keep (nights)</label>
                  <input
                    id="keep"
                    name="keep"
                    type="number"
                    min={1}
                    max={365}
                    value={keep}
                    onChange={(e) => setKeep(Number(e.target.value))}
                  />
                </div>
              </div>
              <button
                type="button"
                className="btn g"
                style={{ marginTop: 12 }}
                disabled={busy !== ""}
                onClick={() =>
                  act("schedule", async () => {
                    await api("/api/backups", {
                      method: "PATCH",
                      json: { hour: hour === "" ? null : Number(hour), keep },
                    });
                    setMsg("Schedule saved");
                  })
                }
              >
                Save schedule
              </button>
            </div>
          )}

          <h2>History</h2>
          <table>
            <thead>
              <tr>
                <th>When</th>
                <th>What</th>
                <th>Result</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {d.runs.length === 0 && (
                <tr>
                  <td colSpan={4} className="note">
                    Nothing yet.
                  </td>
                </tr>
              )}
              {d.runs.map((r: any) => (
                <tr key={r.id}>
                  <td>{fmtDate(r.createdAt)}</td>
                  <td>{r.kind === "backup" ? "Backup" : "Restore test"}</td>
                  <td>
                    <span className={r.status === "ok" ? "ok" : r.status === "failed" ? "rd" : "note"}>
                      {r.status === "ok"
                        ? r.kind === "backup"
                          ? `OK · ${size(r.sizeBytes)} · ${plural(r.manifest?.files ?? 0, "file")}`
                          : `Passed · ${plural(r.manifest?.rows ?? 0, "row")}, ${plural(r.manifest?.files ?? 0, "file")} checked`
                        : r.status === "pruned"
                          ? "Removed (older than the kept nights)"
                          : r.status === "failed"
                            ? `Failed: ${r.error ?? ""}`
                            : r.status}
                    </span>
                  </td>
                  <td>
                    {r.kind === "backup" && r.status === "ok" && (
                      <a className="btn g small" href={`/api/backups/${r.id}/file`}>
                        Download
                      </a>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="note" style={{ marginTop: 12 }}>
            Key {d.config.keyId} made {fmtDate(d.config.keyCreatedAt)}. Lost it?{" "}
            <button
              type="button"
              className="btn g small"
              disabled={busy !== ""}
              onClick={async () => {
                if (
                  !(await askConfirm({
                    message: "Make a new key? Backups made with the old key will still need the old key.",
                    confirmLabel: "Make a new key",
                    danger: true,
                  }))
                )
                  return;
                void act("key", async () => {
                  setNewKey(await api("/api/backups/key", { method: "POST", json: { replace: true } }));
                });
              }}
            >
              Replace the key
            </button>
          </p>
        </>
      )}
    </>
  );
}
