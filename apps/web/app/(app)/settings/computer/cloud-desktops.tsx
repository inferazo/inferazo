"use client";
import { useCallback, useEffect, useState } from "react";
import { api } from "@/lib/client";
import { askConfirm, showToast } from "@/lib/in-page-dialog";

/**
 * Your own server: where bots' desktops run. "This server" (Docker here) or "Inferazo Cloud desktops" (rented on our
 * cloud, docs/cloud-desktops.md). Linking: make a pair code in the Inferazo Cloud workspace (Settings → Plan &
 * billing → Linked servers), type it here.
 */
type Status = {
  plan: string;
  hoursIncluded: number;
  hoursTopups: number;
  hoursUsed: number;
  hoursLeft: number;
  exhausted: boolean;
  desktopsAtOnce: number | null;
  running: number;
  billingUrl: string;
};
type Settings =
  | { available: false }
  | {
      available: true;
      defaultCloudUrl: string;
      suggested?: boolean;
      linked: null | {
        cloudUrl: string;
        accountName: string;
        linkedAt: string;
        useCloud: boolean;
        keepSignIns: boolean;
        status: Status | null;
        error: string | null;
      };
    };

export function CloudDesktops() {
  const [s, setS] = useState<Settings | null>(null);
  const [setup, setSetup] = useState(false);
  const [code, setCode] = useState("");
  const [url, setUrl] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => {
    api<Settings>("/api/computers/cloud")
      .then((r) => {
        setS(r);
        if (r.available && !r.linked && r.suggested) setSetup(true);
      })
      .catch((e) => setErr((e as Error).message));
  }, []);
  useEffect(() => {
    load();
  }, [load]);
  if (!s || !s.available) return null;

  async function run(f: () => Promise<Settings>, ok?: string) {
    setErr("");
    setBusy(true);
    try {
      setS(await f());
      if (ok) showToast(ok);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const linked = s.linked;
  const choose = (useCloud: boolean) =>
    run(
      () => api("/api/computers/cloud", { method: "PATCH", json: { useCloud } }),
      useCloud ? "Bots now use Inferazo Cloud desktops" : "Bots now use this server's desktops",
    );

  return (
    <div className="card" style={{ marginBottom: 18 }}>
      <h3>Desktops</h3>
      <p className="note">Where your bots' computers run.</p>
      <label style={{ display: "block" }}>
        <input
          type="radio"
          name="desk-where"
          checked={!linked?.useCloud}
          disabled={busy}
          onChange={() => choose(false)}
        />{" "}
        <b>This server</b>: desktops run here, in Docker. Nothing leaves your network but the pages the bots open.
      </label>
      <label style={{ display: "block", marginTop: 6 }}>
        <input
          type="radio"
          name="desk-where"
          checked={!!linked?.useCloud}
          disabled={busy}
          onChange={() => (linked ? choose(true) : setSetup(true))}
        />{" "}
        <b>Inferazo Cloud desktops</b>: rent desktops on our cloud, so this server needs no Docker desktops.
      </label>
      <div className="note warn" style={{ marginTop: 10 }}>
        <b>What passes through our cloud:</b> the pages your bots open and their screens (screenshots, the live view,
        recordings), and a saved password only while it is being typed into a sign-in page (it is not stored there).
        Sign-ins stay on the cloud desktop only if you keep them. <b>What stays on this server:</b> chats, files, the
        Vault, models and the bots' reasoning. Your Connect route still works: a task routed through your own computer
        runs on this server's desktops. More: docs/cloud-desktops.md.
      </div>

      {linked ? (
        <div style={{ marginTop: 12 }}>
          <p>
            Linked to <b>{linked.accountName}</b> at {linked.cloudUrl}.
          </p>
          <label style={{ display: "block", marginBottom: 6 }}>
            <input
              type="checkbox"
              checked={linked.keepSignIns}
              disabled={busy}
              onChange={(e) =>
                run(() => api("/api/computers/cloud", { method: "PATCH", json: { keepSignIns: e.target.checked } }))
              }
            />{" "}
            Keep bots signed in on the cloud desktops (their sign-in cookies are then stored on our cloud, in each
            desktop's own home). Off: every task starts signed out, and saved logins are filled each time.
          </label>
          {linked.status ? (
            <p className="note">
              {linked.status.hoursUsed} of {linked.status.hoursIncluded + linked.status.hoursTopups} computer-hours used
              this month; {linked.status.running} running now
              {linked.status.desktopsAtOnce ? ` (at most ${linked.status.desktopsAtOnce} at once)` : ""}.{" "}
              {linked.status.exhausted && (
                <>
                  <b>Hours used up.</b>{" "}
                </>
              )}
              <a href={linked.status.billingUrl} target="_blank" rel="noreferrer">
                Plan, top-ups and linked servers
              </a>
            </p>
          ) : (
            <p className="err">{linked.error ?? "Inferazo Cloud did not answer."}</p>
          )}
          <button
            type="button"
            className="btn g"
            disabled={busy}
            onClick={async () => {
              if (
                await askConfirm({
                  title: "Unlink from Inferazo Cloud?",
                  message:
                    "Bots go back to this server's desktops. The cloud desktops' files and sign-ins are deleted there.",
                  confirmLabel: "Unlink",
                  danger: true,
                })
              )
                run(() => api("/api/computers/cloud", { method: "DELETE" }), "Unlinked");
            }}
          >
            Unlink
          </button>
        </div>
      ) : setup ? (
        <form
          style={{ marginTop: 12 }}
          onSubmit={(e) => {
            e.preventDefault();
            run(
              () => api("/api/computers/cloud", { method: "POST", json: { code, cloudUrl: url || undefined } }),
              "Linked to Inferazo Cloud",
            );
          }}
        >
          <p className="note">
            1. Sign in to Inferazo Cloud (
            <a href={`${s.defaultCloudUrl}/cloud/start`} target="_blank" rel="noreferrer">
              sign up or sign in
            </a>
            ) and add Cloud desktops in Settings → Plan & billing. 2. There, under Linked servers, press "Make a pair
            code". 3. Type the code here.
          </p>
          <label>
            Pair code{" "}
            <input value={code} onChange={(e) => setCode(e.target.value)} placeholder="ABCDE-12345" required />
          </label>{" "}
          <details style={{ display: "inline-block" }}>
            <summary className="note">Another cloud address</summary>
            <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder={s.defaultCloudUrl} />
          </details>{" "}
          <button type="submit" className="btn" disabled={busy || !code}>
            Link
          </button>{" "}
          <button type="button" className="btn g" onClick={() => setSetup(false)}>
            Cancel
          </button>
        </form>
      ) : (
        <p style={{ marginTop: 12 }}>
          <button type="button" className="btn g" onClick={() => setSetup(true)}>
            Set up Inferazo Cloud desktops
          </button>
        </p>
      )}
      {err && <p className="err">{err}</p>}
    </div>
  );
}
