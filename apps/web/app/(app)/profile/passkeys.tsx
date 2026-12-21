"use client";
import { useCallback, useEffect, useState } from "react";
import { authClient } from "@/lib/auth-client";
import { fmtDate } from "@/lib/client";
import { askConfirm } from "@/lib/in-page-dialog";

interface Key {
  id: string;
  name?: string | null;
  createdAt?: string | Date | null;
  deviceType?: string;
}

/** Profile → Passkeys: add one (this device or a security key), see them, remove them. */
export function Passkeys() {
  const [keys, setKeys] = useState<Key[] | null>(null);
  const [name, setName] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const r = await authClient.passkey.listUserPasskeys();
    if (r.error) throw new Error(r.error.message);
    setKeys((r.data ?? []) as Key[]);
  }, []);
  useEffect(() => {
    load().catch((e) => setErr(e.message));
  }, [load]);

  async function add() {
    setErr("");
    if (!window.PublicKeyCredential) {
      setErr("This browser can't make passkeys here. Passkeys need the app's address to use HTTPS and a host name.");
      return;
    }
    setBusy(true);
    const r = await authClient.passkey
      .addPasskey({ name: name.trim() || undefined })
      .catch((e: Error) => ({ error: { message: e.message } }));
    setBusy(false);
    if (r?.error) setErr(r.error.message || "The passkey wasn't added");
    else {
      setName("");
      await load();
    }
  }

  async function remove(k: Key) {
    if (
      !(await askConfirm({
        message: `Remove the passkey ${k.name || ""}? You can no longer sign in with it.`,
        confirmLabel: "Remove",
        danger: true,
      }))
    )
      return;
    const r = await authClient.passkey.deletePasskey({ id: k.id });
    if (r.error) setErr(r.error.message ?? "Could not remove it");
    await load();
  }

  return (
    <div className="card">
      <h3>Passkeys</h3>
      <p className="note">
        Sign in with your fingerprint, face, device PIN or a security key instead of an email link. The private key
        stays on your device.
      </p>
      {err && <p className="err">{err}</p>}
      {keys && keys.length === 0 && <p className="note">No passkeys yet.</p>}
      {keys?.map((k) => (
        <div key={k.id} className="row" style={{ justifyContent: "space-between", padding: "6px 0" }}>
          <span>
            {k.name || "Passkey"}
            <span className="note">
              {" "}
              · added {k.createdAt ? fmtDate(String(k.createdAt)) : "-"}
              {k.deviceType === "multiDevice" ? " · synced" : ""}
            </span>
          </span>
          <button type="button" className="btn g" onClick={() => remove(k)}>
            Remove
          </button>
        </div>
      ))}
      <div className="row" style={{ gap: 8, marginTop: 8, flexWrap: "wrap" }}>
        <input
          aria-label="Passkey name"
          placeholder="Name, e.g. Work laptop"
          style={{ maxWidth: 260 }}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <button type="button" className="btn" disabled={busy} onClick={add}>
          {busy ? "Waiting for your device…" : "Add a passkey"}
        </button>
      </div>
    </div>
  );
}
