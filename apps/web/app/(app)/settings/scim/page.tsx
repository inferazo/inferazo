"use client";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { api, fmtDate } from "@/lib/client";
import { askConfirm } from "@/lib/in-page-dialog";

interface View {
  baseUrl: string;
  token: { hint: string; createdAt: string; lastUsedAt: string | null } | null;
  provisionedUsers: number;
  newToken?: string;
}

export default function ScimSettings() {
  const [v, setV] = useState<View | null>(null);
  const [token, setToken] = useState("");
  const [err, setErr] = useState("");
  const load = useCallback(async () => setV(await api("/api/settings/scim")), []);
  useEffect(() => {
    load().catch((e) => setErr(e.message));
  }, [load]);

  async function make() {
    if (
      v?.token &&
      !(await askConfirm({
        message: "Make a new token? The current one stops working at once.",
        confirmLabel: "Make a new token",
        danger: true,
      }))
    )
      return;
    setErr("");
    try {
      const r: View = await api("/api/settings/scim", { method: "POST" });
      setToken(r.newToken ?? "");
      setV(r);
    } catch (e) {
      setErr((e as Error).message);
    }
  }

  if (!v) return <p className="note">{err || "Loading…"}</p>;
  return (
    <>
      <p className="note">
        <Link href="/settings">Settings</Link> / Automatic user setup
      </p>
      <h1>Automatic user setup (SCIM)</h1>
      <p className="note">
        Your identity provider (Microsoft Entra ID, Okta, others) adds people to this workspace, keeps their details and
        roles in step with its groups, and removes them: deactivating someone there signs them out here at once. Roles
        from groups use the mappings under <Link href="/settings/sso">Single sign-on → Roles</Link>. Step-by-step setup
        is in the install's documentation (docs/scim.md).
      </p>
      {err && <p className="err">{err}</p>}
      <div className="card">
        <h3>Tenant URL</h3>
        <p>
          <code>{v.baseUrl}</code>
        </p>
        <h3>Secret token</h3>
        {token ? (
          <p className="note">
            Copy it into your identity provider now; it is shown only once: <code>{token}</code>
          </p>
        ) : v.token ? (
          <p className="note">
            Token {v.token.hint} made {fmtDate(v.token.createdAt)}
            {v.token.lastUsedAt ? `, last used ${fmtDate(v.token.lastUsedAt)}` : ", not used yet"}.
          </p>
        ) : (
          <p className="note">No token yet: automatic user setup is off.</p>
        )}
        <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
          <button type="button" className="btn" onClick={make}>
            {v.token ? "Make a new token" : "Make a token"}
          </button>
          {v.token && (
            <button
              type="button"
              className="btn g"
              onClick={async () => {
                if (
                  !(await askConfirm({
                    message: "Turn automatic user setup off? The token stops working; people already set up stay.",
                    confirmLabel: "Turn it off",
                    danger: true,
                  }))
                )
                  return;
                setToken("");
                try {
                  setV(await api("/api/settings/scim", { method: "DELETE" }));
                } catch (e) {
                  setErr((e as Error).message);
                }
              }}
            >
              Turn off
            </button>
          )}
        </div>
        <p className="note">{v.provisionedUsers} people set up by your identity provider so far.</p>
      </div>
    </>
  );
}
