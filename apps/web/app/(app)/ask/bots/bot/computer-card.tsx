"use client";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { api } from "@/lib/client";
import { ComputerApprovalCard } from "@/lib/computer-approval-card";
import { FormCard, type FormCardData } from "@/lib/form-card";
import { COMPUTER_STATUS, usePageVisible } from "./computer-panel";
import { Icon } from "./icons";

/** A bot's computer card under a chat message (room_messages.attachments, apps/web/lib/server/computer-chat.ts). */
export interface ComputerAttachment {
  type: "computer";
  sessionId: string;
  kind: "progress" | "status" | "approval" | "needs" | "signin" | "signup" | "result";
  approvalId?: string;
  /** The site a sign-in card is for. */
  site?: string;
  done?: boolean;
}

interface Detail {
  id: string;
  status: string;
  active: boolean;
  needs: string | null;
  site?: string | null;
  form?: FormCardData | null;
  approval: { id: string; tool: string; summary: string } | null;
  recording: string | null;
  downloads: { name: string; size: number; state: string; savedId: string | null }[];
  pages?: { url: string; site: string; title: string }[];
  canSave: boolean;
  filesUntil: string | null;
}

const ext = (name: string) => (/\.([a-z0-9]{1,4})$/i.exec(name)?.[1] ?? "").toUpperCase();
const kb = (n: number) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

/**
 * What a computer task adds to the conversation, Grok Bot style: under the result the recording and the downloaded
 * files (Save to Library); under "I need your OK" the step's Approve / Deny; under "I need you" a button that shows the
 * screen. It reads the session (polling only while the session is still going and the tab is shown).
 */
export function ComputerChatCard({
  a,
  canAct,
  admin = canAct,
  onOpenComputer,
}: {
  a: ComputerAttachment;
  /** May act on it at all (not a read-only view); the server still decides who may approve or sign in. */
  canAct: boolean;
  /** A workspace admin: may save a sign-in to the Vault and downloads to the Library. */
  admin?: boolean;
  onOpenComputer: () => void;
}) {
  const [d, setD] = useState<Detail | null>(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState("");
  const [watch, setWatch] = useState(false);
  const visible = usePageVisible();
  const load = useCallback(async () => setD(await api<Detail>(`/api/computer-sessions/${a.sessionId}`)), [a.sessionId]);
  const live = !!d?.active;

  useEffect(() => {
    if (a.kind === "progress" || a.kind === "status") return;
    load().catch((e) => setErr((e as Error).message));
  }, [a.kind, load]);
  useEffect(() => {
    if (!live || !visible || a.kind === "progress" || a.kind === "status" || a.kind === "result") return;
    const t = setInterval(() => load().catch(() => {}), 3000);
    return () => clearInterval(t);
  }, [live, visible, a.kind, load]);

  async function act(key: string, fn: () => Promise<unknown>) {
    setErr("");
    setBusy(key);
    try {
      await fn();
      await load();
    } catch (e) {
      setErr((e as Error).message);
    }
    setBusy("");
  }

  if (a.kind === "progress" || a.kind === "status") return null;
  if (!d) return err ? <p className="note">{err}</p> : null;

  if (a.kind === "signin")
    return (
      <SignInCard
        sessionId={a.sessionId}
        site={a.site ?? d.site ?? "the site"}
        open={d.status === "waiting_person"}
        status={d.active ? "Back to work." : (COMPUTER_STATUS[d.status] ?? d.status)}
        canAct={canAct}
        admin={admin}
        form={d.form ?? null}
        onOpenComputer={onOpenComputer}
        onDone={() => load().catch(() => {})}
      />
    );

  if (a.kind === "signup")
    return (
      <SignUpCard
        sessionId={a.sessionId}
        site={a.site ?? "the site"}
        open={d.status === "waiting_person"}
        status={d.active ? "Back to work." : (COMPUTER_STATUS[d.status] ?? d.status)}
        canAct={canAct}
        onOpenComputer={onOpenComputer}
        onDone={() => load().catch(() => {})}
      />
    );

  if (a.kind === "approval") {
    // The Permissions card (what the step does and on which site, why it waits): an admin or the person who asked
    // may decide; typing "yes" or "no" in the chat answers it too when it is the only open one.
    return (
      <div className="bp-cc" data-testid="computer-approval-chat">
        {a.approvalId && canAct ? (
          <ComputerApprovalCard id={a.approvalId} compact onDone={() => load().catch(() => {})} />
        ) : (
          <p className="note">{d.approval ? "Waiting for a person to approve." : "Answered."}</p>
        )}
        {d.active && (
          <button type="button" className="btn g small" onClick={onOpenComputer}>
            Show the screen
          </button>
        )}
        {err && <p className="err">{err}</p>}
      </div>
    );
  }

  if (a.kind === "needs") {
    const open = d.status === "waiting_person";
    return (
      <div className="bp-cc" data-testid="computer-needs">
        {open ? (
          <>
            {d.form && <FormCard f={d.form} compact onDone={() => load().catch(() => {})} />}
            <button type="button" className="btn small" onClick={onOpenComputer}>
              Show the screen
            </button>
          </>
        ) : (
          <p className="note">{d.active ? "Back to work." : (COMPUTER_STATUS[d.status] ?? d.status)}</p>
        )}
      </div>
    );
  }

  const files = d.downloads.filter((f) => f.state === "completed");
  const pages = d.pages ?? [];
  return (
    <div className="bp-cc" data-testid="computer-result">
      {pages.length > 0 && (
        <ul className="bp-chips" aria-label="Pages it visited">
          {pages.map((p) => (
            <li key={p.url}>
              <a className="bp-chip" href={p.url} target="_blank" rel="noopener noreferrer nofollow" title={p.url}>
                {/* a letter badge, not the site's favicon: nothing is fetched from the site for the chat */}
                <span className="bp-chip-ico" aria-hidden="true">
                  {p.site.charAt(0).toUpperCase()}
                </span>
                <span className="bp-chip-t">{p.title}</span>
              </a>
            </li>
          ))}
        </ul>
      )}
      {files.length > 0 && (
        <ul className="bp-files" aria-label="Files">
          {files.map((f) => (
            <li key={f.name} className="bp-file" data-testid="computer-file">
              <span className="bp-file-ico" aria-hidden="true">
                <Icon name="file" size={18} />
                <span>{ext(f.name)}</span>
              </span>
              <span className="bp-file-body">
                {f.savedId ? (
                  <a className="bp-file-name" href={`/api/library/files/${f.savedId}`} download={f.name}>
                    {f.name}
                  </a>
                ) : (
                  <span className="bp-file-name">{f.name}</span>
                )}
                <span className="note">
                  {kb(f.size)}
                  {f.savedId ? (
                    <>
                      {" · "}
                      <Link href="/ask/library">In the Library</Link>
                    </>
                  ) : null}
                </span>
              </span>
              {!f.savedId &&
                (d.canSave && admin ? (
                  <button
                    type="button"
                    className="btn g small"
                    disabled={busy !== ""}
                    onClick={() =>
                      act(`save:${f.name}`, () =>
                        api(`/api/computer-sessions/${d.id}/downloads`, { method: "POST", json: { name: f.name } }),
                      )
                    }
                  >
                    {busy === `save:${f.name}` ? "Saving…" : "Save to Library"}
                  </button>
                ) : (
                  <span className="note">{d.canSave ? "An admin can save it" : "No longer kept"}</span>
                ))}
            </li>
          ))}
        </ul>
      )}
      <div className="row" style={{ gap: 6 }}>
        {d.recording && (
          <button type="button" className="btn g small" aria-expanded={watch} onClick={() => setWatch(!watch)}>
            <Icon name="media" size={14} /> {watch ? "Hide the recording" : "Watch the recording"}
          </button>
        )}
        <button type="button" className="btn g small" onClick={onOpenComputer}>
          <Icon name="computer" size={14} /> Bot's computer
        </button>
      </div>
      {watch && d.recording && (
        // biome-ignore lint/a11y/useMediaCaption: a screen recording without speech
        <video className="bp-cc-video" src={d.recording} controls preload="metadata" />
      )}
      {err && <p className="err">{err}</p>}
    </div>
  );
}

/** What came of a sign-in, in words (signInForPerson's state). */
const SIGN_IN_SAID: Record<string, string> = {
  signed_in: "Signed in. The bot carries on.",
  needs_code: "The site asks for a 2-step code next.",
  captcha: "The site shows a captcha: take control of the computer and solve it, then switch back to Watching.",
  still_login: "That didn't work: the site still shows its sign-in page. Check the details and try again.",
};

/**
 * The login wall, Grok Bot style: "Sign in to <site> · Vault · Opens a secure form [Open]", then an in-page form
 * (never a browser dialog). The server types the username and password into the waiting sign-in page itself
 * (computer-sessions.ts signInForPerson); the model never sees them. Admins may tick "Securely save to Bot's Vault";
 * for others the sign-in is used once. A 2-step code shows the code form, a captcha asks the person to take control,
 * a wrong password offers another try. Inferazo Cloud keeps no sign-ins: the card says sign-ins run on your own
 * server.
 */
type SignupInfo = {
  available: boolean;
  site?: string;
  email?: string;
  existing?: "vault" | "earlier" | null;
  decision?: "created" | "signin" | "skip" | null;
  waiting?: boolean;
  canCreate?: boolean;
  saveTo?: "bot" | "personal" | null;
};

const SIGNUP_SAID: Record<string, string> = {
  created: "Account made. The password is in the Vault; the bot carries on.",
  needs_code: "Account made. The site sent a code to confirm it: the bot asks for it next.",
  captcha: "The site shows a captcha: take control to finish, then switch back to Watching.",
  still_signup: "The form is filled but still open (a box to tick?): the bot looks at it again.",
  signin: "The bot signs in with the account it has.",
  skip: "No account made. The bot stopped here.",
};

/**
 * Grok Bot's account check before signing up: "Create an account on <site>? Uses <email>" [Create] [Not now], or,
 * when the bot already has an account there, [Sign in instead]. Creating always asks (every mode); the server makes
 * the password, keeps it in the Vault and fills the form (computer-signup.ts). The password never comes here.
 */
export function SignUpCard({
  sessionId,
  site,
  open,
  status,
  canAct,
  onOpenComputer,
  onDone,
}: {
  sessionId: string;
  site: string;
  open: boolean;
  status: string;
  canAct: boolean;
  onOpenComputer?: () => void;
  onDone: () => void;
}) {
  const [info, setInfo] = useState<SignupInfo | null>(null);
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState("");
  const [said, setSaid] = useState("");
  useEffect(() => {
    if (!canAct) return;
    let live = true;
    api<SignupInfo>(`/api/computer-sessions/${sessionId}/sign-up`)
      .then((o) => live && setInfo(o))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [sessionId, canAct]);

  async function decide(decision: "create" | "signin" | "skip") {
    setErr("");
    setBusy(decision);
    try {
      const r = await api<{ decision: string; state?: string }>(`/api/computer-sessions/${sessionId}/sign-up`, {
        method: "POST",
        json: { decision },
      });
      setSaid(SIGNUP_SAID[r.state ?? r.decision] ?? "Done. The bot carries on.");
      onDone();
    } catch (x) {
      setErr((x as Error).message);
    }
    setBusy("");
  }

  // the server decides (loginsOn: own server, or a Cloud plan with saved logins)
  const trial = info?.available === false;
  const waiting = open && canAct && !trial && !said && info?.waiting !== false;
  const decided = info?.decision ? SIGNUP_SAID[info.decision === "created" ? "created" : info.decision] : "";
  return (
    <div className="bp-cc" data-testid="computer-signup">
      <div className="bp-signin">
        <span className="bp-signin-ico" aria-hidden="true">
          <Icon name="lock" size={18} />
        </span>
        <span className="bp-signin-body">
          <b>{info?.existing ? `Sign in to ${site} instead?` : `Create an account on ${site}?`}</b>
          <span className="note">
            {trial
              ? "Accounts are made on your own server, not on app.inferazo.com"
              : info?.existing
                ? info.existing === "vault"
                  ? "A login for it is in the Vault"
                  : "The bot made an account there before"
                : info?.email
                  ? `Uses ${info.email}`
                  : "Vault · a new password, never shown to the bot"}
          </span>
        </span>
      </div>
      {waiting && (
        <div className="row" style={{ gap: 6, marginTop: 6 }}>
          {info?.existing ? (
            <button type="button" className="btn small" disabled={!!busy} onClick={() => decide("signin")}>
              {busy === "signin" ? "…" : "Sign in instead"}
            </button>
          ) : info?.canCreate ? (
            <button type="button" className="btn small" disabled={!!busy} onClick={() => decide("create")}>
              {busy === "create" ? "Creating…" : "Create"}
            </button>
          ) : null}
          <button type="button" className="btn g small" disabled={!!busy} onClick={() => decide("skip")}>
            Not now
          </button>
        </div>
      )}
      {waiting && info && !info.existing && !info.canCreate && (
        <p className="note">There is nowhere to keep its password: an admin can create it.</p>
      )}
      {(said || decided) && <p className="note">{said || decided}</p>}
      {said === SIGNUP_SAID.captcha && onOpenComputer && (
        <button type="button" className="btn g small" onClick={onOpenComputer}>
          Show the screen
        </button>
      )}
      {!open && !said && !decided && <p className="note">{status}</p>}
      {err && <p className="err">{err}</p>}
    </div>
  );
}

export function SignInCard({
  sessionId,
  site,
  open,
  status,
  canAct,
  admin,
  form: codeForm,
  onOpenComputer,
  onDone,
}: {
  sessionId: string;
  site: string;
  open: boolean;
  status: string;
  canAct: boolean;
  admin: boolean;
  form?: FormCardData | null;
  onOpenComputer?: () => void;
  onDone: () => void;
}) {
  const [form, setForm] = useState(false);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [save, setSave] = useState(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [state, setState] = useState("");
  // What this person may keep (GET .../sign-in): admins save to the bot's Vault, members to their own when allowed.
  const [saveTo, setSaveTo] = useState<"bot" | "personal" | null>(admin ? "bot" : null);
  // available:false from GET .../sign-in (Inferazo Cloud): sign-ins run on your own server.
  const [unavailable, setUnavailable] = useState(false);
  // the server decides (loginsOn: own server, or a Cloud plan with saved logins)
  const trial = unavailable;

  // Asked once while the card can act: what to offer is known before Open.
  useEffect(() => {
    if (!open || !canAct) return;
    let live = true;
    api<{ available?: boolean; canSave: boolean; saveTo: "bot" | "personal" | null }>(
      `/api/computer-sessions/${sessionId}/sign-in`,
    )
      .then((o) => {
        if (!live) return;
        if (o.available === false) setUnavailable(true);
        setSaveTo(o.canSave ? o.saveTo : null);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [open, canAct, sessionId]);
  const openForm = () => setForm(true);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setErr("");
    setBusy(true);
    try {
      const r = await api<{ state: string; saved: boolean }>(`/api/computer-sessions/${sessionId}/sign-in`, {
        method: "POST",
        json: { site, username, password, save: !!saveTo && save },
      });
      setPassword("");
      setForm(false);
      setState(r.state);
      onDone();
    } catch (x) {
      setErr((x as Error).message);
    }
    setBusy(false);
  }

  const said = state ? (SIGN_IN_SAID[state] ?? "Sent. The bot looks at the page again.") : "";
  return (
    <div className="bp-cc" data-testid="computer-signin">
      <div className="bp-signin">
        <span className="bp-signin-ico" aria-hidden="true">
          <Icon name="lock" size={18} />
        </span>
        <span className="bp-signin-body">
          <b>Sign in to {site}</b>
          <span className="note">
            Vault · {trial ? "Sign-ins run on your own server, not on app.inferazo.com" : "Opens a secure form"}
          </span>
        </span>
        {open && canAct && !trial && state !== "signed_in" && (
          <button type="button" className="btn small" onClick={openForm}>
            {state === "still_login" ? "Try again" : "Open"}
          </button>
        )}
      </div>
      {said && <p className={state === "still_login" ? "err" : "note"}>{said}</p>}
      {open && state === "needs_code" && codeForm && <FormCard f={codeForm} compact onDone={onDone} />}
      {open && (state === "captcha" || (state === "needs_code" && !codeForm)) && onOpenComputer && (
        <button type="button" className="btn g small" onClick={onOpenComputer}>
          Show the screen
        </button>
      )}
      {!open && !said && <p className="note">{status}</p>}
      {err && !form && <p className="err">{err}</p>}
      {form && (
        // biome-ignore lint/a11y/noStaticElementInteractions: clicking the backdrop cancels; Escape does too
        <div className="ipd-back" onMouseDown={(e) => e.target === e.currentTarget && !busy && setForm(false)}>
          <div
            className="ipd bp-signin-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby={`si-${sessionId}`}
            onKeyDown={(e) => e.key === "Escape" && !busy && setForm(false)}
          >
            <h2 id={`si-${sessionId}`}>Sign in to {site}</h2>
            <p className="note">
              Typed into the page by your server. The bot never sees it, and nothing here goes into the chat or the
              activity log.
            </p>
            <form onSubmit={submit} className="col" style={{ gap: 8 }}>
              <label className="col" style={{ gap: 4 }}>
                <span>Email or username</span>
                <input
                  autoComplete="username"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  // biome-ignore lint/a11y/noAutofocus: the form opened for this field
                  autoFocus
                />
              </label>
              <label className="col" style={{ gap: 4 }}>
                <span>Password</span>
                <input
                  type="password"
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
              </label>
              {saveTo ? (
                <label className="row" style={{ gap: 6, alignItems: "center" }}>
                  <input type="checkbox" checked={save} onChange={(e) => setSave(e.target.checked)} />
                  {saveTo === "bot" ? "Securely save to Bot's Vault" : "Securely save for my tasks"}
                </label>
              ) : (
                <p className="note">Used once for this task and not kept. An admin can save logins to the Vault.</p>
              )}
              {err && <p className="err">{err}</p>}
              <div className="row" style={{ gap: 6, justifyContent: "flex-end" }}>
                <button type="button" className="btn g small" disabled={busy} onClick={() => setForm(false)}>
                  Cancel
                </button>
                <button type="submit" className="btn small" disabled={busy || !password}>
                  {busy ? "Signing in…" : "Submit"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
