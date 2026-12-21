"use client";
import { useEffect, useState } from "react";
import { authClient } from "@/lib/auth-client";

export default function SignIn() {
  const [email, setEmail] = useState("");
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [code, setCode] = useState("");

  // A used or expired link comes back here with ?error=... (better-auth: INVALID_TOKEN, EXPIRED_TOKEN, ...).
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    if (q.getAll("error").includes("sso"))
      setErr("Single sign-on didn't complete. Try again, or ask your admin to check the SSO settings.");
    else if (q.get("error"))
      setErr("That sign-in link has expired or was already used. Enter your email for a new one.");
  }, []);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr("");
    const next = new URLSearchParams(window.location.search).get("next") || "/";
    const r = await authClient.signIn.magicLink({
      email,
      callbackURL: next.startsWith("/") ? next : "/",
      errorCallbackURL: "/sign-in?error=link",
    });
    setBusy(false);
    if (r.error) setErr(r.error.message ?? "Could not send the link");
    else setSent(true);
  }

  // The code in the email stands for its link (packages/auth/src/signin-code.ts): the desktop app can't receive the
  // link (it opens the system browser), so the person types the code here and this window opens the link itself.
  async function withCode(e: React.FormEvent) {
    e.preventDefault();
    setErr("");
    setBusy(true);
    const r = await fetch("/api/sign-in-code", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, code }),
    });
    const j = await r.json().catch(() => ({}));
    if (r.ok && typeof j.url === "string" && j.url.startsWith("/")) window.location.href = j.url;
    else {
      setBusy(false);
      setErr(j.error || "That code didn't work. Ask for a new one.");
    }
  }

  async function sso() {
    setErr("");
    if (!email.includes("@")) {
      setErr("Enter your work email first");
      return;
    }
    setBusy(true);
    const next = new URLSearchParams(window.location.search).get("next") || "/";
    const r = await fetch("/api/auth/sign-in/sso", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email,
        callbackURL: next.startsWith("/") ? next : "/",
        errorCallbackURL: "/sign-in?error=sso",
      }),
    });
    const j = await r.json().catch(() => ({}));
    setBusy(false);
    if (r.ok && j.url) window.location.href = j.url;
    else
      setErr(
        r.status === 404
          ? "Your email's domain has no single sign-on here. Use an email link."
          : j.message || "Could not start single sign-on",
      );
  }

  async function withPasskey() {
    setErr("");
    setBusy(true);
    const next = new URLSearchParams(window.location.search).get("next") || "/";
    const r = await authClient.signIn.passkey().catch((e: Error) => ({ error: { message: e.message } }));
    setBusy(false);
    if (r?.error) setErr(r.error.message || "Passkey sign-in didn't complete");
    else window.location.href = next.startsWith("/") ? next : "/";
  }

  return (
    <main className="center">
      <div className="box">
        <div className="logo">
          <s />
          Inferazo
        </div>
        {sent ? (
          <form onSubmit={withCode}>
            <h1>Check your email</h1>
            <p className="note">
              We sent a sign-in link and a code to {email}. Open the link, or type the code here. Both work once and
              expire in 10 minutes.
            </p>
            <label htmlFor="code">Code from the email</label>
            <input
              id="code"
              inputMode="numeric"
              autoComplete="one-time-code"
              placeholder="123 456"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              required
            />
            {err && <p className="err">{err}</p>}
            <button type="submit" className="btn" style={{ width: "100%", marginTop: 14 }} disabled={busy}>
              {busy ? "Signing in…" : "Sign in with the code"}
            </button>
            <button
              type="button"
              className="btn g"
              style={{ width: "100%", marginTop: 8 }}
              disabled={busy}
              onClick={() => {
                setSent(false);
                setCode("");
                setErr("");
              }}
            >
              Use another email
            </button>
          </form>
        ) : (
          <form onSubmit={submit}>
            <h1>Sign in</h1>
            <p className="note">We email you a one-time link and code. No password.</p>
            <label htmlFor="email">Work email</label>
            <input
              id="email"
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              autoComplete="email"
            />
            {err && <p className="err">{err}</p>}
            <button type="submit" className="btn" style={{ width: "100%", marginTop: 14 }} disabled={busy}>
              {busy ? "Sending…" : "Email me a sign-in link"}
            </button>
            <button
              type="button"
              className="btn g"
              style={{ width: "100%", marginTop: 8 }}
              disabled={busy}
              onClick={sso}
            >
              Sign in with SSO
            </button>
            <button
              type="button"
              className="btn g"
              style={{ width: "100%", marginTop: 8 }}
              disabled={busy}
              onClick={withPasskey}
            >
              Sign in with a passkey
            </button>
          </form>
        )}
      </div>
    </main>
  );
}
