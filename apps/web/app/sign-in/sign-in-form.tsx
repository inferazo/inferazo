"use client";
import { useEffect, useRef, useState } from "react";
import { authClient } from "@/lib/auth-client";
import { useTurnstile } from "./turnstile";

export type SignInOptions = { google: boolean; password: boolean; turnstileSiteKey: string | null };

type View = "start" | "password" | "signup" | "forgot" | "sent" | "mailed" | "desktop";

type DesktopBridge = { openInBrowser?: (path: string) => Promise<void> };
const desktop = () =>
  typeof window === "undefined"
    ? undefined
    : (window as unknown as { __INFERAZO_DESKTOP__?: DesktopBridge }).__INFERAZO_DESKTOP__;

function nextPath(): string {
  const n = new URLSearchParams(window.location.search).get("next") || "/";
  return n.startsWith("/") && !n.startsWith("//") ? n : "/";
}

/** Only known codes are shown, so a crafted link cannot put its own words on this page. */
function errorFromQuery(q: URLSearchParams): string {
  const all = q.getAll("error");
  if (all.includes("sso"))
    return "Single sign-on didn't complete. Try again, or ask your admin to check the SSO settings.";
  if (all.includes("google")) {
    if (all.includes("account_not_linked"))
      return "This email already has an account that couldn't be linked to Google. Sign in with an email link.";
    if (all.includes("signup_disabled") || all.includes("unable_to_create_user"))
      return "No account could be made for this Google address. This server may be invite-only: ask your administrator.";
    return "Google sign-in didn't complete. Try again, or use an email link.";
  }
  if (all.includes("invalid_token") || all.includes("token_expired"))
    return "That link has expired or was already used. Sign in to get a new one.";
  if (all.length) return "That sign-in link has expired or was already used. Enter your email for a new one.";
  return "";
}

const full = { width: "100%", marginTop: 8 } as const;

export function SignInForm({ google, password: passwordOn, turnstileSiteKey }: SignInOptions) {
  const [view, setView] = useState<View>("start");
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [mailedWhat, setMailedWhat] = useState("");
  const [code, setCode] = useState("");
  const [handoff, setHandoff] = useState<{ id: string; key: string; code: string } | null>(null);
  const poll = useRef<ReturnType<typeof setInterval> | null>(null);
  const bot = useTurnstile(turnstileSiteKey);

  useEffect(() => {
    setErr(errorFromQuery(new URLSearchParams(window.location.search)));
    return () => {
      if (poll.current) clearInterval(poll.current);
    };
  }, []);

  function go(v: View) {
    setErr("");
    setView(v);
  }

  const notReady = turnstileSiteKey && !bot.ready ? "Wait for the bot check to finish, then try again." : "";

  async function emailLink(e: React.FormEvent) {
    e.preventDefault();
    if (notReady) return setErr(notReady);
    setBusy(true);
    setErr("");
    const r = await authClient.signIn.magicLink({
      email,
      callbackURL: nextPath(),
      errorCallbackURL: "/sign-in?error=link",
      fetchOptions: { headers: bot.headers() },
    });
    setBusy(false);
    if (r.error) setErr(r.error.message ?? "Could not send the link");
    else setView("sent");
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

  async function signInPassword(e: React.FormEvent) {
    e.preventDefault();
    if (notReady) return setErr(notReady);
    setBusy(true);
    setErr("");
    const r = await authClient.signIn.email({
      email,
      password,
      callbackURL: nextPath(),
      fetchOptions: { headers: bot.headers() },
    });
    setBusy(false);
    if (!r.error) {
      window.location.href = nextPath();
      return;
    }
    if (r.error.status === 403 && /verif/i.test(r.error.message ?? "")) {
      setMailedWhat(`This email isn't confirmed yet. We sent a new confirmation link to ${email}: open it to finish.`);
      setView("mailed");
    } else if (r.error.status === 401) setErr("Wrong email or password.");
    else setErr(r.error.message || "Could not sign in");
  }

  async function signUp(e: React.FormEvent) {
    e.preventDefault();
    if (notReady) return setErr(notReady);
    if (password.length < 10) return setErr("Use at least 10 characters for your password.");
    setBusy(true);
    setErr("");
    const r = await authClient.signUp.email({
      email,
      password,
      name: name.trim() || email.split("@")[0] || email,
      callbackURL: nextPath(),
      fetchOptions: { headers: bot.headers() },
    });
    setBusy(false);
    if (r.error) {
      setErr(
        /exist/i.test(r.error.message ?? "")
          ? "This email already has an account. Sign in, or use Forgot password."
          : r.error.message || "Could not create the account",
      );
      return;
    }
    setPassword("");
    setMailedWhat(`We sent a confirmation link to ${email}. Open it to finish creating your account.`);
    setView("mailed");
  }

  async function forgot(e: React.FormEvent) {
    e.preventDefault();
    if (notReady) return setErr(notReady);
    setBusy(true);
    setErr("");
    const r = await authClient.requestPasswordReset({
      email,
      redirectTo: "/reset-password",
      fetchOptions: { headers: bot.headers() },
    });
    setBusy(false);
    if (r.error) return setErr(r.error.message || "Could not send the email");
    setMailedWhat(`If ${email} has an account, we sent it a link to set a new password. It expires in an hour.`);
    setView("mailed");
  }

  async function withGoogle() {
    setErr("");
    const d = desktop();
    if (d) return googleFromDesktop(d);
    setBusy(true);
    const r = await authClient.signIn.social({
      provider: "google",
      callbackURL: nextPath(),
      errorCallbackURL: "/sign-in?error=google",
    });
    if (r?.error) {
      setBusy(false);
      setErr(r.error.message || "Could not start Google sign-in");
    }
  }

  // Google refuses sign-in inside app windows: the desktop app opens this server's /sign-in/desktop page in the
  // browser and this window asks until it is approved there (packages/auth/src/handoff.ts).
  async function googleFromDesktop(d: DesktopBridge) {
    if (!d.openInBrowser) {
      setErr("Update the Inferazo desktop app to sign in with Google here, or use an email link.");
      return;
    }
    setBusy(true);
    const r = await fetch("/api/auth/desktop-handoff/start", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    const h = await r.json().catch(() => null);
    setBusy(false);
    if (!r.ok || !h?.id) return setErr("Could not start sign-in. Try again.");
    setHandoff(h);
    setView("desktop");
    try {
      await d.openInBrowser(`/sign-in/desktop?h=${encodeURIComponent(h.id)}&google=1`);
    } catch {
      setErr("Could not open your browser.");
    }
    if (poll.current) clearInterval(poll.current);
    poll.current = setInterval(async () => {
      const p = await fetch("/api/auth/desktop-handoff/redeem", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: h.id, key: h.key }),
      }).catch(() => null);
      const j = p ? await p.json().catch(() => ({})) : {};
      if (j.status === "done") {
        if (poll.current) clearInterval(poll.current);
        window.location.href = nextPath();
      } else if (j.status === "gone" || (p && !p.ok)) {
        if (poll.current) clearInterval(poll.current);
        setErr(j.message || "The sign-in request expired. Start again.");
      }
    }, 2000);
  }

  async function sso() {
    setErr("");
    if (!email.includes("@")) {
      setErr("Enter your work email first");
      return;
    }
    setBusy(true);
    const r = await fetch("/api/auth/sign-in/sso", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, callbackURL: nextPath(), errorCallbackURL: "/sign-in?error=sso" }),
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
    const r = await authClient.signIn.passkey().catch((e: Error) => ({ error: { message: e.message } }));
    setBusy(false);
    if (r?.error) setErr(r.error.message || "Passkey sign-in didn't complete");
    else window.location.href = nextPath();
  }

  const emailField = (
    <>
      <label htmlFor="email">Email</label>
      <input
        id="email"
        type="email"
        required
        value={email}
        onChange={(e) => setEmail(e.target.value)}
        autoComplete="email"
      />
    </>
  );
  const googleButton = google ? (
    <button type="button" className="btn g" style={full} disabled={busy} onClick={withGoogle}>
      Continue with Google
    </button>
  ) : null;
  const back = (
    <button type="button" className="btn g" style={full} disabled={busy} onClick={() => go("start")}>
      Other ways to sign in
    </button>
  );

  return (
    <main className="center">
      <div className="box">
        <div className="logo">
          <s />
          Inferazo
        </div>
        {view === "sent" ? (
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
              style={full}
              disabled={busy}
              onClick={() => {
                setCode("");
                go("start");
              }}
            >
              Use another email
            </button>
          </form>
        ) : view === "mailed" ? (
          <div>
            <h1>Check your email</h1>
            <p className="note">{mailedWhat}</p>
            {back}
          </div>
        ) : view === "desktop" ? (
          <div>
            <h1>Continue in your browser</h1>
            <p className="note">
              We opened Inferazo in your browser. Sign in with Google there, check that it shows this code, and press
              Sign in the desktop app. This window signs in by itself.
            </p>
            <p style={{ fontSize: 32, letterSpacing: 6, fontWeight: 700, textAlign: "center", margin: "18px 0" }}>
              {handoff?.code}
            </p>
            {err && <p className="err">{err}</p>}
            <button
              type="button"
              className="btn g"
              style={full}
              onClick={() => {
                if (poll.current) clearInterval(poll.current);
                go("start");
              }}
            >
              Cancel
            </button>
          </div>
        ) : view === "password" ? (
          <form onSubmit={signInPassword}>
            <h1>Sign in with a password</h1>
            {emailField}
            <label htmlFor="password">Password</label>
            <input
              id="password"
              type="password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="current-password"
            />
            {bot.element}
            {err && <p className="err">{err}</p>}
            <button type="submit" className="btn" style={{ width: "100%", marginTop: 14 }} disabled={busy}>
              {busy ? "Signing in…" : "Sign in"}
            </button>
            <button type="button" className="btn g" style={full} disabled={busy} onClick={() => go("forgot")}>
              Forgot password
            </button>
            <button type="button" className="btn g" style={full} disabled={busy} onClick={() => go("signup")}>
              Create an account
            </button>
            {back}
          </form>
        ) : view === "signup" ? (
          <form onSubmit={signUp}>
            <h1>Create an account</h1>
            <label htmlFor="name">Your name</label>
            <input id="name" value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" />
            {emailField}
            <label htmlFor="new-password">Password</label>
            <input
              id="new-password"
              type="password"
              required
              minLength={10}
              maxLength={128}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="new-password"
            />
            <p className="note">At least 10 characters. We email you a link to confirm the address.</p>
            {bot.element}
            {err && <p className="err">{err}</p>}
            <button type="submit" className="btn" style={{ width: "100%", marginTop: 14 }} disabled={busy}>
              {busy ? "Creating…" : "Create account"}
            </button>
            {googleButton}
            <button type="button" className="btn g" style={full} disabled={busy} onClick={() => go("password")}>
              I have an account
            </button>
          </form>
        ) : view === "forgot" ? (
          <form onSubmit={forgot}>
            <h1>Reset your password</h1>
            <p className="note">We email you a link to set a new password.</p>
            {emailField}
            {bot.element}
            {err && <p className="err">{err}</p>}
            <button type="submit" className="btn" style={{ width: "100%", marginTop: 14 }} disabled={busy}>
              {busy ? "Sending…" : "Email me a reset link"}
            </button>
            <button type="button" className="btn g" style={full} disabled={busy} onClick={() => go("password")}>
              Back to password sign-in
            </button>
          </form>
        ) : (
          <form onSubmit={emailLink}>
            <h1>Sign in</h1>
            {googleButton && <div style={{ marginBottom: 14 }}>{googleButton}</div>}
            <p className="note">
              {passwordOn ? "Or get a one-time link and code by email." : "We email you a one-time link and code."}
            </p>
            {emailField}
            {bot.element}
            {err && <p className="err">{err}</p>}
            <button type="submit" className="btn" style={{ width: "100%", marginTop: 14 }} disabled={busy}>
              {busy ? "Sending…" : "Email me a sign-in link"}
            </button>
            {passwordOn && (
              <button type="button" className="btn g" style={full} disabled={busy} onClick={() => go("password")}>
                Sign in with a password
              </button>
            )}
            <button type="button" className="btn g" style={full} disabled={busy} onClick={sso}>
              Sign in with SSO
            </button>
            <button type="button" className="btn g" style={full} disabled={busy} onClick={withPasskey}>
              Sign in with a passkey
            </button>
          </form>
        )}
      </div>
    </main>
  );
}
