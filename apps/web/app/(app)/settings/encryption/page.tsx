"use client";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { api, fmtDate } from "@/lib/client";
import { askConfirm, askText, showToast } from "@/lib/in-page-dialog";

interface Job {
  kind: "encrypt" | "rotate_dek" | "decrypt";
  status: string;
  phase: string;
  done: number;
  total: number;
  passes: number;
  startedAt: string;
  finishedAt: string | null;
  error: string | null;
}

interface View {
  mode: "saas" | "onprem";
  enabled: boolean;
  provider: string;
  where: string;
  byok: { addr: string; mount: string; keyName: string; namespace?: string | null } | null;
  activeKey: { id: string; createdAt: string; kekRef: string } | null;
  retiringKeys: number;
  kekRotatedAt: string | null;
  dekRotatedAt: string | null;
  encryptedAt: string | null;
  migratePending: boolean;
  job: Job | null;
  canUseOwnKey: boolean;
  decryptAllowed: boolean;
  lastBackupAt: string | null;
}

const JOB_NAME: Record<Job["kind"], string> = {
  encrypt: "Encrypting existing data",
  rotate_dek: "Re-encrypting under the new data key",
  decrypt: "Storing the data unencrypted",
};

const PHASE: Record<string, string> = { files: "files", vectors: "search index", verify: "final check", done: "done" };

function running(j: Job | null): boolean {
  return !!j && (j.status === "queued" || j.status === "running");
}

export default function EncryptionSettings() {
  const [v, setV] = useState<View | null>(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState("");
  const [backedUp, setBackedUp] = useState(false);
  const [own, setOwn] = useState({ addr: "", mount: "transit", keyName: "", token: "", namespace: "" });
  const [showOwn, setShowOwn] = useState(false);
  const load = useCallback(async () => setV(await api("/api/settings/encryption")), []);
  useEffect(() => {
    load().catch((e) => setErr(e.message));
  }, [load]);
  // While a key job runs, follow its progress.
  useEffect(() => {
    if (!running(v?.job ?? null)) return;
    const t = setInterval(() => load().catch(() => {}), 3000);
    return () => clearInterval(t);
  }, [v?.job, load]);

  async function act(action: string, extra: Record<string, unknown> = {}, done?: string) {
    setErr("");
    setBusy(action);
    try {
      setV(await api("/api/settings/encryption", { method: "POST", json: { action, ...extra } }));
      if (done) showToast(done);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy("");
    }
  }

  if (!v) return <p className="note">{err || "Loading…"}</p>;
  const job = v.job;
  const pct = job?.total ? Math.min(100, Math.round((job.done / job.total) * 100)) : 0;
  const ownKey = v.provider === "byok";
  return (
    <>
      <p className="note">
        <Link href="/settings">Settings</Link> / Encryption
      </p>
      <h1>Encryption</h1>
      <p className="note">
        Chats, bot conversations, memory, documents and their text, uploaded files, recordings and screenshots, meeting
        and Scribe audio and transcripts, bot email and pages are stored encrypted (AES-256-GCM). Someone who gets a
        copy of the database, the files or a backup can't read them without this workspace's key. People using the app
        see everything as before.
      </p>
      {err && <p className="err">{err}</p>}

      <div className="card" data-testid="encryption-status">
        <h3>Status</h3>
        <p>
          {v.enabled ? <strong>On.</strong> : <strong>Off: new content is stored unencrypted.</strong>}{" "}
          {v.enabled &&
            v.migratePending &&
            !running(job) &&
            "Content from before encryption was on is not encrypted yet."}
          {v.enabled && !v.migratePending && v.encryptedAt && `Everything was encrypted on ${fmtDate(v.encryptedAt)}.`}
        </p>
        <p className="note">Key: {v.where}.</p>
        {v.activeKey && (
          <p className="note">
            Data key {v.activeKey.id} made {fmtDate(v.activeKey.createdAt)}
            {v.retiringKeys > 0 &&
              `; ${v.retiringKeys} older key${v.retiringKeys === 1 ? "" : "s"} kept until re-encryption ends`}
            .
          </p>
        )}
        <p className="note">
          Key-encryption key last rotated: {v.kekRotatedAt ? fmtDate(v.kekRotatedAt) : "never"}. Data key last rotated:{" "}
          {v.dekRotatedAt ? fmtDate(v.dekRotatedAt) : "never"}.
        </p>
        {job && (
          <div data-testid="encryption-job">
            <p>
              {JOB_NAME[job.kind]}:{" "}
              {running(job)
                ? `${pct}% (${PHASE[job.phase] ?? "stored text"}${job.passes ? `, check ${job.passes + 1}` : ""})`
                : job.status === "done"
                  ? `finished ${job.finishedAt ? fmtDate(job.finishedAt) : ""}`
                  : `stopped: ${job.error ?? job.status}`}
            </p>
            {running(job) && <progress max={100} value={pct} style={{ width: "100%" }} />}
            {running(job) && (
              <p className="note">The app keeps working while this runs. It carries on by itself after a restart.</p>
            )}
          </div>
        )}
      </div>

      {(!v.enabled || v.migratePending) && (
        <div className="card">
          <h3>{v.enabled ? "Encrypt existing data" : "Turn encryption on"}</h3>
          <p className="note">
            Encrypts what is already stored, in the background, while people keep working. Make a backup first:{" "}
            {v.lastBackupAt ? `the last one is from ${fmtDate(v.lastBackupAt)}` : "there is no backup yet"} (
            <Link href="/backups">Backups</Link>).
          </p>
          {v.mode === "onprem" && (
            <label className="row" style={{ gap: 8 }}>
              <input type="checkbox" checked={backedUp} onChange={(e) => setBackedUp(e.target.checked)} />I have a
              backup of this workspace
            </label>
          )}
          <button
            type="button"
            className="btn"
            disabled={!!busy || running(job)}
            onClick={() => act("encrypt", { backupConfirmed: backedUp }, "Encryption started")}
          >
            {busy === "encrypt" ? "Starting…" : "Encrypt existing data"}
          </button>
        </div>
      )}

      {v.enabled && v.activeKey && (
        <div className="card">
          <h3>Rotate keys</h3>
          <p className="note">
            <strong>Key-encryption key</strong>: makes a new one and re-wraps the data keys with it. Takes a moment;
            stored content is not touched.
          </p>
          <button
            type="button"
            className="btn g"
            disabled={!!busy}
            onClick={async () => {
              if (
                await askConfirm({
                  message: "Rotate the key-encryption key now? The data keys are re-wrapped; nothing else changes.",
                  confirmLabel: "Rotate now",
                })
              )
                await act("rotate_kek", {}, "Key-encryption key rotated");
            }}
          >
            {busy === "rotate_kek" ? "Rotating…" : "Rotate now"}
          </button>
          <p className="note" style={{ marginTop: 12 }}>
            <strong>Data key</strong>: makes a new data key and re-encrypts everything under it in the background, then
            destroys the old key.
          </p>
          <button
            type="button"
            className="btn g"
            disabled={!!busy || running(job)}
            onClick={async () => {
              if (
                await askConfirm({
                  message:
                    "Rotate the data key now? Everything stored is re-encrypted in the background; the app keeps working.",
                  confirmLabel: "Rotate now",
                })
              )
                await act("rotate_dek", {}, "Data key rotation started");
            }}
          >
            {busy === "rotate_dek" ? "Starting…" : "Rotate data key now"}
          </button>
        </div>
      )}

      <div className="card">
        <h3>Your own key</h3>
        {ownKey && v.byok ? (
          <>
            <p className="note">
              The data keys are wrapped by your Transit key <code>{v.byok.keyName}</code> on <code>{v.byok.addr}</code>.
              This server asks it to unwrap them as it needs them and forgets them within a minute: revoking the token
              there stops this server reading the workspace's content.
            </p>
            <button
              type="button"
              className="btn g"
              disabled={!!busy}
              onClick={async () => {
                if (
                  await askConfirm({
                    message: "Go back to the server's key? The data keys are re-wrapped by it.",
                    confirmLabel: "Use the server's key",
                    danger: true,
                  })
                )
                  await act("own_key_off", {}, "Back on the server's key");
              }}
            >
              Use the server's key instead
            </button>
          </>
        ) : !v.canUseOwnKey ? (
          <p className="note">
            Keep the key that protects this workspace's content in your own HashiCorp Vault or OpenBao (Transit). This
            is part of the Team plan (<Link href="/settings/billing">Plan &amp; billing</Link>).
          </p>
        ) : !showOwn ? (
          <>
            <p className="note">
              Keep the key that protects this workspace's content in your own HashiCorp Vault or OpenBao (Transit
              secrets engine). This server never stores it: it asks your Vault to unwrap the data keys, and stops being
              able to read the content when you revoke its token.
            </p>
            <button type="button" className="btn g" onClick={() => setShowOwn(true)}>
              Use my own key
            </button>
          </>
        ) : (
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              await act("own_key", { byok: own }, "Now using your own key");
              setOwn((o) => ({ ...o, token: "" }));
            }}
          >
            <label>
              Vault or OpenBao address
              <input
                value={own.addr}
                placeholder="https://vault.example.com"
                onChange={(e) => setOwn({ ...own, addr: e.target.value })}
              />
            </label>
            <label>
              Transit mount
              <input value={own.mount} onChange={(e) => setOwn({ ...own, mount: e.target.value })} />
            </label>
            <label>
              Key name
              <input value={own.keyName} onChange={(e) => setOwn({ ...own, keyName: e.target.value })} />
            </label>
            <label>
              Namespace (Vault Enterprise only)
              <input value={own.namespace} onChange={(e) => setOwn({ ...own, namespace: e.target.value })} />
            </label>
            <label>
              Token (may encrypt, decrypt and rewrap with that key; never shown again)
              <input
                type="password"
                autoComplete="off"
                value={own.token}
                onChange={(e) => setOwn({ ...own, token: e.target.value })}
              />
            </label>
            <p className="note">The key is tried first: a test key is wrapped and unwrapped before anything changes.</p>
            <div className="row" style={{ gap: 8 }}>
              <button type="submit" className="btn" disabled={!!busy}>
                {busy === "own_key" ? "Checking the key…" : "Use this key"}
              </button>
              <button type="button" className="btn g" onClick={() => setShowOwn(false)}>
                Cancel
              </button>
            </div>
          </form>
        )}
      </div>

      {v.enabled && v.decryptAllowed && (
        <div className="card">
          <h3>Store unencrypted</h3>
          <p className="note">
            Decrypts everything stored and turns encryption off. The person who runs this server allowed it
            (CONTENT_ENCRYPTION_ALLOW_DECRYPT). Make a backup first.
          </p>
          <button
            type="button"
            className="btn g"
            disabled={!!busy || running(job)}
            onClick={async () => {
              const t = await askText({
                message: "Type DECRYPT to store this workspace's content unencrypted.",
                confirmLabel: "Decrypt",
                danger: true,
              });
              if (t !== null) await act("decrypt", { confirm: t.trim() }, "Decryption started");
            }}
          >
            Decrypt and turn off
          </button>
        </div>
      )}
    </>
  );
}
