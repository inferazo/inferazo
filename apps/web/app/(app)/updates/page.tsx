"use client";
import { useCallback, useEffect, useState } from "react";
import { api, fmtDate } from "@/lib/client";
import { WHATS_NEW } from "@/lib/whats-new";
import { OnYourServer } from "../on-your-server";

function WhatsNew() {
  const r = WHATS_NEW[0];
  if (!r) return null;
  return (
    <div className="card">
      <h3>
        What's new{" "}
        <span className="note">
          · {r.version}, {r.date}
        </span>
      </h3>
      <ul style={{ margin: "6px 0 0", paddingLeft: 20 }}>
        {r.items.map((i) => (
          <li key={i}>{i}</li>
        ))}
      </ul>
    </div>
  );
}

/** Updates (S.updates): signed, re-tested bundles; nothing installs until an admin approves it. */
export default function Updates() {
  const [d, setD] = useState<any>(null);
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState("");
  const [open, setOpen] = useState<string | null>(null);

  const load = useCallback(async () => setD(await api("/api/updates")), []);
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
  if (d.managed) {
    return (
      <>
        <h1>Updates</h1>
        <WhatsNew />
        <OnYourServer
          what="On an install, Inferazo sends signed update packages with newer versions of the chat, the document reader and the models, each re-tested before release. Nothing updates until an admin approves it; offices without internet load the package from a USB stick."
          why="Inferazo Cloud is kept up to date by Inferazo, so there is nothing to install here."
        />
      </>
    );
  }
  const available = d.bundles.filter((b: any) => b.canInstall);
  const approved = d.bundles.find((b: any) => b.status === "approved");
  const history = d.bundles.filter((b: any) => !b.canInstall);

  return (
    <>
      <h1>Updates</h1>
      <p className="note">Installed: version {d.installed} · nothing updates until an admin approves it</p>
      {err && <p className="err">{err}</p>}
      {msg && <p className="ok">{msg}</p>}
      <WhatsNew />

      {approved && (
        <div className="card" style={{ borderColor: "var(--am)" }}>
          <h3>
            {d.bundles.some((b: any) => b.version === approved.version && b.canRollBack) ? "Rolling back to " : ""}
            {approved.version} installs at {fmtDate(approved.installAt)}
          </h3>
          <p className="note">
            The server's updater checks the signature again, pulls the pinned images and restarts; this page shows the
            result.
          </p>
          <button
            type="button"
            className="btn g"
            disabled={busy !== ""}
            onClick={() =>
              act(
                "cancel",
                async () =>
                  void (await api(`/api/updates/${approved.id}`, { method: "POST", json: { action: "cancel" } })),
              )
            }
          >
            Cancel
          </button>
        </div>
      )}

      {available.length === 0 && !approved && (
        <div className="card">
          <p>No update waiting. You're on {d.installed}.</p>
        </div>
      )}
      {available.map((b: any) => (
        <div className="card" key={b.id}>
          <h3>Version {b.version} is available</h3>
          <p>{b.notes}</p>
          {b.retest.length > 0 && (
            <p className="note">
              Re-tested before release:{" "}
              {b.retest
                .map((r: any) =>
                  r.before !== undefined && r.before !== null
                    ? `${r.suite} ${r.before} → ${r.after}`
                    : `${r.suite} ${r.after}`,
                )
                .join(" · ")}
              . Signed by Inferazo (key {b.keyId}).
            </p>
          )}
          <div className="row">
            <button
              type="button"
              className="btn"
              disabled={busy !== "" || !!approved}
              onClick={() =>
                act("approve", async () => {
                  const r = await api(`/api/updates/${b.id}`, { method: "POST", json: { action: "approve" } });
                  setMsg(`Approved: installs at ${fmtDate(r.installAt)}`);
                })
              }
            >
              Install tonight at 22:00
            </button>
            <button type="button" className="btn g" onClick={() => setOpen(open === b.id ? null : b.id)}>
              {open === b.id ? "Hide changes" : "Read what changes"}
            </button>
          </div>
          {open === b.id && (
            <div style={{ marginTop: 12 }}>
              {b.changes.length > 0 && (
                <ul>
                  {b.changes.map((c: string) => (
                    <li key={c}>{c}</li>
                  ))}
                </ul>
              )}
              <table>
                <thead>
                  <tr>
                    <th>Service</th>
                    <th>Exact version</th>
                  </tr>
                </thead>
                <tbody>
                  {b.images.map((i: any) => (
                    <tr key={i.name}>
                      <td>{i.name}</td>
                      <td style={{ overflowWrap: "anywhere" }}>
                        {i.ref}@{i.digest}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      ))}

      <h2>History</h2>
      <div className="line">
        <div>
          <b>{d.installed}</b> <span className="note">installed now</span>
        </div>
        <span className="pill ok">Current</span>
      </div>
      {history
        .filter((b: any) => b.version !== d.installed || b.status !== "installed")
        .map((b: any) => (
          <div className="line" key={b.id}>
            <div>
              <b>{b.version}</b>{" "}
              <span className="note">
                {b.status === "installed"
                  ? `installed ${fmtDate(b.decidedAt)}`
                  : b.status === "refused"
                    ? `refused: ${b.notes}`
                    : b.status === "failed"
                      ? b.notes
                      : `${b.status} · loaded ${fmtDate(b.createdAt)}`}
              </span>
            </div>
            {b.canRollBack ? (
              <button
                type="button"
                className="btn g small"
                disabled={busy !== "" || !!approved}
                onClick={() =>
                  act("rollback", async () => {
                    const r = await api(`/api/updates/${b.id}`, { method: "POST", json: { action: "approve" } });
                    setMsg(`Roll back to ${b.version} approved for ${fmtDate(r.installAt)}`);
                  })
                }
              >
                Roll back to this
              </button>
            ) : (
              <span className={`pill ${b.status === "refused" || b.status === "failed" ? "rd" : ""}`}>{b.status}</span>
            )}
          </div>
        ))}

      <div className="card" style={{ marginTop: 16 }}>
        <h3>No internet here?</h3>
        <p className="note">
          Load the signed update file from a USB stick: copy the .izu.json file into the server's updates/incoming
          folder, or pick it here. It is checked against Inferazo's public key before it is listed.
        </p>
        <label htmlFor="bundle-file">Signed update file</label>
        <input
          id="bundle-file"
          name="bundle"
          type="file"
          accept=".json,application/json"
          disabled={busy !== ""}
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = "";
            if (!f) return;
            void act("upload", async () => {
              const res = await fetch("/api/updates", { method: "POST", body: await f.text() });
              const j = await res.json().catch(() => ({}));
              if (!res.ok) throw new Error(j.reason ? `Refused: ${j.reason}` : (j.error ?? "Upload failed"));
              setMsg(`Version ${j.version} checked and listed`);
            });
          }}
        />
      </div>
    </>
  );
}
