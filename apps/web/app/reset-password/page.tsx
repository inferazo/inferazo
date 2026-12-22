"use client";
import { useEffect, useState } from "react";
import { authClient } from "@/lib/auth-client";

/** The emailed reset link lands here with ?token=... (or ?error=INVALID_TOKEN when it expired). */
export default function ResetPassword() {
  const [token, setToken] = useState("");
  const [password, setPassword] = useState("");
  const [again, setAgain] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);

  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    setToken(q.get("token") || "");
    if (q.get("error") || !q.get("token"))
      setErr("This reset link has expired or was already used. Ask for a new one.");
  }, []);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (password.length < 10) return setErr("Use at least 10 characters.");
    if (password !== again) return setErr("The two passwords don't match.");
    setBusy(true);
    setErr("");
    const r = await authClient.resetPassword({ newPassword: password, token });
    setBusy(false);
    if (r.error) setErr(r.error.message || "Could not set the password. Ask for a new link.");
    else setDone(true);
  }

  return (
    <main className="center">
      <div className="box">
        <div className="logo">
          <s />
          Inferazo
        </div>
        <h1>Set a new password</h1>
        {done ? (
          <>
            <p className="note">Your password is set. Other signed-in devices were signed out.</p>
            <a className="btn" style={{ display: "block", textAlign: "center", marginTop: 14 }} href="/sign-in">
              Sign in
            </a>
          </>
        ) : (
          <form onSubmit={submit}>
            <label htmlFor="pw">New password</label>
            <input
              id="pw"
              type="password"
              required
              minLength={10}
              maxLength={128}
              autoComplete="new-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
            <label htmlFor="pw2">Type it again</label>
            <input
              id="pw2"
              type="password"
              required
              autoComplete="new-password"
              value={again}
              onChange={(e) => setAgain(e.target.value)}
            />
            {err && <p className="err">{err}</p>}
            <button type="submit" className="btn" style={{ width: "100%", marginTop: 14 }} disabled={busy || !token}>
              {busy ? "Saving…" : "Set password"}
            </button>
            <a className="btn g" style={{ display: "block", textAlign: "center", marginTop: 8 }} href="/sign-in">
              Back to sign in
            </a>
          </form>
        )}
      </div>
    </main>
  );
}
