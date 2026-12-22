"use client";
import { useEffect, useState } from "react";
import { authClient } from "@/lib/auth-client";

type Info = { code: string; startedAt: number; approved: boolean };

/**
 * The browser half of desktop sign-in: sign in here (Google, or any other way), compare the code with the one the
 * app shows, then approve. The app's window gets its own session (packages/auth/src/handoff.ts).
 */
export function ApproveDesktop({ google }: { google: boolean }) {
  const [id, setId] = useState("");
  const [info, setInfo] = useState<Info | null>(null);
  const [me, setMe] = useState<{ email: string } | null | undefined>(undefined);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);

  useEffect(() => {
    const h = new URLSearchParams(window.location.search).get("h") || "";
    setId(h);
    (async () => {
      const r = await fetch("/api/auth/desktop-handoff/info", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: h }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) setErr(j.message || "This sign-in request has expired. Start again in the app.");
      else setInfo(j);
      const s = await authClient.getSession();
      setMe(s.data?.user ? { email: s.data.user.email } : null);
    })();
  }, []);

  const here = () => `/sign-in/desktop?h=${encodeURIComponent(id)}`;

  async function withGoogle() {
    setBusy(true);
    const r = await authClient.signIn.social({
      provider: "google",
      callbackURL: here(),
      errorCallbackURL: `/sign-in?error=google&next=${encodeURIComponent(here())}`,
    });
    if (r?.error) {
      setBusy(false);
      setErr(r.error.message || "Could not start Google sign-in");
    }
  }

  async function approve() {
    setBusy(true);
    setErr("");
    const r = await fetch("/api/auth/desktop-handoff/approve", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id }),
    });
    const j = await r.json().catch(() => ({}));
    setBusy(false);
    if (r.ok) setDone(true);
    else setErr(j.message || "Could not sign in the app. Start again in the app.");
  }

  const full = { width: "100%", marginTop: 8 } as const;

  return (
    <main className="center">
      <div className="box">
        <div className="logo">
          <s />
          Inferazo
        </div>
        <h1>Sign in the desktop app</h1>
        {done ? (
          <p className="note">The desktop app is signing in. You can close this tab.</p>
        ) : !info ? (
          err ? (
            <p className="err">{err}</p>
          ) : (
            <p className="note">Loading…</p>
          )
        ) : info.approved ? (
          <p className="note">This request was already used. Start again in the app if it isn't signed in.</p>
        ) : me === undefined ? (
          <p className="note">Loading…</p>
        ) : me === null ? (
          <>
            <p className="note">
              Sign in here first. Then you'll confirm the code the desktop app shows: <b>{info.code}</b>
            </p>
            {err && <p className="err">{err}</p>}
            {google && (
              <button type="button" className="btn" style={full} disabled={busy} onClick={withGoogle}>
                Continue with Google
              </button>
            )}
            <a
              className="btn g"
              style={{ ...full, display: "block", textAlign: "center" }}
              href={`/sign-in?next=${encodeURIComponent(here())}`}
            >
              Sign in another way
            </a>
          </>
        ) : (
          <>
            <p className="note">
              Does the Inferazo desktop app on your computer show <b>{info.code}</b>? Only continue if it does and you
              started this sign-in yourself.
            </p>
            <p style={{ fontSize: 32, letterSpacing: 6, fontWeight: 700, textAlign: "center", margin: "18px 0" }}>
              {info.code}
            </p>
            {err && <p className="err">{err}</p>}
            <button type="button" className="btn" style={full} disabled={busy} onClick={approve}>
              {busy ? "Signing in…" : `Sign in the desktop app as ${me.email}`}
            </button>
            <button
              type="button"
              className="btn g"
              style={full}
              disabled={busy}
              onClick={async () => {
                await authClient.signOut();
                setMe(null);
              }}
            >
              Use another account
            </button>
          </>
        )}
      </div>
    </main>
  );
}
