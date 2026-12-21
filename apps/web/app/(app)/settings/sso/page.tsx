"use client";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { api } from "@/lib/client";
import { askConfirm } from "@/lib/in-page-dialog";

interface View {
  redirectUri: string;
  provider: {
    issuer: string;
    clientId: string;
    hasClientSecret: boolean;
    domains: string[];
    emailClaim: string;
    extraScopes: string[];
  } | null;
  settings: {
    defaultRole: "member" | "admin";
    groupsClaim: string;
    groupRoles: { group: string; role: "member" | "admin" }[];
    requireSso: boolean;
    breakGlassUserId: string | null;
    strongAuthForAdmins: boolean;
  };
  owners: { userId: string; email: string }[];
  admins: { userId: string; email: string; role: string; hasPasskey: boolean }[];
}

export default function SsoSettings() {
  const [v, setV] = useState<View | null>(null);
  const [f, setF] = useState({
    issuer: "",
    clientId: "",
    clientSecret: "",
    domains: "",
    emailClaim: "email",
    extraScopes: "",
  });
  const [maps, setMaps] = useState<{ key: string; group: string; role: "member" | "admin" }[]>([]);
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");
  const [test, setTest] = useState<{ ok: boolean; steps: { step: string; ok: boolean; detail: string }[] } | null>(
    null,
  );

  const load = useCallback(async () => {
    const d: View = await api("/api/settings/sso");
    setV(d);
    setF({
      issuer: d.provider?.issuer ?? "",
      clientId: d.provider?.clientId ?? "",
      clientSecret: "",
      domains: d.provider?.domains.join(", ") ?? "",
      emailClaim: d.provider?.emailClaim ?? "email",
      extraScopes: d.provider?.extraScopes.join(" ") ?? "",
    });
    setMaps(d.settings.groupRoles.map((m) => ({ ...m, key: crypto.randomUUID() })));
  }, []);
  useEffect(() => {
    load().catch((e) => setErr(e.message));
  }, [load]);

  async function save(body: Record<string, unknown>, done = "Saved") {
    setErr("");
    setMsg("");
    try {
      await api("/api/settings/sso", { method: "PUT", json: body });
      setMsg(done);
      await load();
    } catch (e) {
      setErr((e as Error).message);
    }
  }

  if (!v) return <p className="note">{err || "Loading…"}</p>;
  const s = v.settings;
  return (
    <>
      <p className="note">
        <Link href="/settings">Settings</Link> / Single sign-on
      </p>
      <h1>Single sign-on (Microsoft Entra ID, Okta, any OIDC provider)</h1>
      <p className="note">
        People with an email at your domains sign in through your identity provider. Someone signing in for the first
        time joins this workspace with the default role, or the role their groups give. Step-by-step setup for Entra ID
        and Okta is in the install's documentation (docs/sso.md).
      </p>
      {err && <p className="err">{err}</p>}
      {msg && <p className="note">{msg}</p>}

      <div className="card">
        <h3>1. Register Inferazo at your identity provider</h3>
        <p className="note">Use this sign-in redirect URI (a web app, authorization code flow):</p>
        <p>
          <code>{v.redirectUri}</code>
        </p>
      </div>

      <div className="card">
        <h3>2. Your provider's details</h3>
        <label htmlFor="iss">Issuer URL</label>
        <input
          id="iss"
          placeholder="https://login.microsoftonline.com/<tenant id>/v2.0 or https://<you>.okta.com"
          value={f.issuer}
          onChange={(e) => setF({ ...f, issuer: e.target.value })}
        />
        <label htmlFor="cid">Client (application) id</label>
        <input id="cid" value={f.clientId} onChange={(e) => setF({ ...f, clientId: e.target.value })} />
        <label htmlFor="sec">Client secret</label>
        <input
          id="sec"
          type="password"
          autoComplete="off"
          placeholder={v.provider?.hasClientSecret ? "Saved (encrypted). Type a new one to replace it." : ""}
          value={f.clientSecret}
          onChange={(e) => setF({ ...f, clientSecret: e.target.value })}
        />
        <label htmlFor="dom">Allowed email domains (comma-separated)</label>
        <input
          id="dom"
          placeholder="example.com, example.co.uk"
          value={f.domains}
          onChange={(e) => setF({ ...f, domains: e.target.value })}
        />
        <label htmlFor="ec">Email claim (Entra without the email claim: preferred_username)</label>
        <input
          id="ec"
          style={{ maxWidth: 260 }}
          value={f.emailClaim}
          onChange={(e) => setF({ ...f, emailClaim: e.target.value })}
        />
        <label htmlFor="sc">Extra scopes (optional; Okta and Dex: groups)</label>
        <input
          id="sc"
          style={{ maxWidth: 260 }}
          value={f.extraScopes}
          onChange={(e) => setF({ ...f, extraScopes: e.target.value })}
        />
        <div className="row" style={{ gap: 8, marginTop: 12, flexWrap: "wrap" }}>
          <button
            type="button"
            className="btn"
            onClick={() =>
              save({
                issuer: f.issuer,
                clientId: f.clientId,
                ...(f.clientSecret ? { clientSecret: f.clientSecret } : {}),
                domains: f.domains,
                emailClaim: f.emailClaim,
                extraScopes: f.extraScopes,
              })
            }
          >
            Save provider
          </button>
          <button
            type="button"
            className="btn g"
            disabled={!v.provider}
            onClick={async () => {
              setTest(null);
              try {
                setTest(await api("/api/settings/sso/test", { method: "POST" }));
              } catch (e) {
                setErr((e as Error).message);
              }
            }}
          >
            Test sign-in
          </button>
          {v.provider && (
            <button
              type="button"
              className="btn g"
              onClick={async () => {
                if (
                  !(await askConfirm({
                    message: "Remove single sign-on? People then sign in with email links.",
                    confirmLabel: "Remove",
                    danger: true,
                  }))
                )
                  return;
                await api("/api/settings/sso", { method: "DELETE" }).catch((e) => setErr(e.message));
                await load();
              }}
            >
              Remove
            </button>
          )}
        </div>
        {test && (
          <ul className="note">
            {test.steps.map((t) => (
              <li key={t.step} style={{ color: t.ok ? undefined : "var(--err, #b00)" }}>
                {t.ok ? "✓" : "✗"} {t.step}: {t.detail}
              </li>
            ))}
            {test.ok && (
              <li>
                All checks passed. To try the whole sign-in, open a private window and use Sign in with SSO with an
                account at your domain.
              </li>
            )}
          </ul>
        )}
      </div>

      <div className="card">
        <h3>3. Roles</h3>
        <label htmlFor="dr">Role for people signing in the first time</label>
        <select
          id="dr"
          style={{ maxWidth: 200 }}
          value={s.defaultRole}
          onChange={(e) => save({ defaultRole: e.target.value })}
        >
          <option value="member">Member</option>
          <option value="admin">Admin</option>
        </select>
        <label htmlFor="gc">Groups claim in the ID token</label>
        <input
          id="gc"
          style={{ maxWidth: 260 }}
          defaultValue={s.groupsClaim}
          onBlur={(e) => e.target.value !== s.groupsClaim && save({ groupsClaim: e.target.value })}
        />
        <p className="note">
          A group listed here gives its role at every sign-in (the highest wins; owners are never changed). Entra sends
          group object ids; Okta and most others send group names.
        </p>
        {maps.map((m, i) => (
          <div className="row" key={m.key} style={{ gap: 8, marginBottom: 6 }}>
            <input
              aria-label="Group"
              value={m.group}
              onChange={(e) => setMaps(maps.map((x, j) => (j === i ? { ...x, group: e.target.value } : x)))}
            />
            <select
              aria-label="Role"
              style={{ maxWidth: 140 }}
              value={m.role}
              onChange={(e) =>
                setMaps(maps.map((x, j) => (j === i ? { ...x, role: e.target.value as "member" | "admin" } : x)))
              }
            >
              <option value="member">Member</option>
              <option value="admin">Admin</option>
            </select>
            <button type="button" className="btn g" onClick={() => setMaps(maps.filter((_, j) => j !== i))}>
              Remove
            </button>
          </div>
        ))}
        <div className="row" style={{ gap: 8 }}>
          <button
            type="button"
            className="btn g"
            onClick={() => setMaps([...maps, { key: crypto.randomUUID(), group: "", role: "member" }])}
          >
            Add a group
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => save({ groupRoles: maps.map(({ group, role }) => ({ group, role })) })}
          >
            Save roles
          </button>
        </div>
      </div>

      <div className="card">
        <h3>4. Require SSO</h3>
        <p className="note">
          On: everyone signs in through your identity provider; email links work only for the break-glass owner below,
          so you can still get in if the provider is down.
        </p>
        <label className="row" style={{ margin: "8px 0", color: "var(--ink)" }}>
          <input
            type="checkbox"
            style={{ width: 20, minHeight: 20 }}
            checked={s.requireSso}
            disabled={!v.provider}
            onChange={(e) => save({ requireSso: e.target.checked })}
          />
          Require SSO {s.requireSso ? "on" : "off"}
        </label>
        <label htmlFor="bg">Break-glass owner</label>
        <select
          id="bg"
          style={{ maxWidth: 360 }}
          value={s.breakGlassUserId ?? ""}
          onChange={(e) => save({ breakGlassUserId: e.target.value || null })}
        >
          <option value="">Choose an owner…</option>
          {v.owners.map((o) => (
            <option key={o.userId} value={o.userId}>
              {o.email}
            </option>
          ))}
        </select>
      </div>

      <div className="card">
        <h3>5. Passkey or SSO for admins</h3>
        <p className="note">
          On: owners and admins sign in with a passkey (Profile → Passkeys) or single sign-on, never with an email link.
          The break-glass owner above can still use an email link. Turn it on after your admins have added passkeys.
        </p>
        <label className="row" style={{ margin: "8px 0", color: "var(--ink)" }}>
          <input
            type="checkbox"
            style={{ width: 20, minHeight: 20 }}
            checked={s.strongAuthForAdmins}
            onChange={(e) => save({ strongAuthForAdmins: e.target.checked })}
          />
          Passkey or SSO for admins {s.strongAuthForAdmins ? "on" : "off"}
        </label>
        {v.admins.some((a) => !a.hasPasskey) && (
          <p className="note">
            Without a passkey yet:{" "}
            {v.admins
              .filter((a) => !a.hasPasskey)
              .map((a) => a.email)
              .join(", ")}
            {v.provider ? " (they can still use single sign-on)" : ""}
          </p>
        )}
      </div>
    </>
  );
}
