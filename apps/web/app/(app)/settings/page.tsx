"use client";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { api, fmtDay, plural, usd } from "@/lib/client";
import { ApiKeys } from "./api-keys";
import { SearchServices } from "./search-services";

function ConnectorSettings() {
  const [c, setC] = useState<any>(null);
  useEffect(() => {
    api("/api/connectors")
      .then(setC)
      .catch(() => {});
  }, []);
  if (!c) return null;
  const saas = c.mode === "saas";
  const ready = c.connectors.filter((x: any) => x.status === "ready").length;
  return (
    <div className="card" id="connectors">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <div>
          <h3>Connectors</h3>
          <p className="note">
            {c.connectors.length} connected ({ready} working) · {plural(c.pendingApprovals, "call")} waiting for
            approval. Keys are encrypted on {saas ? "the hosted server" : "this server"} with the install key; sign-ins
            use the office's own Google and Microsoft apps (
            {c.apps.map((a: any) => a.provider).join(", ") || "none saved yet"}
            ).
          </p>
          <p className="note">
            Available here:{" "}
            {c.kinds
              .filter((k: any) => k.allowed)
              .map((k: any) => k.label)
              .join(" · ")}
            .
          </p>
          {saas ? (
            <p className="note">
              Runs on your own server, not on app.inferazo.com: shared folders on the server and other apps.
            </p>
          ) : (
            <p className="note">
              Other apps: {c.catalog.length} vetted open-source add-ons, each run in its own locked container per
              connection.
            </p>
          )}
        </div>
        <div className="row">
          <Link className="btn g" href="/connectors/new/mcp">
            Add MCP server
          </Link>
          <Link className="btn g" href="/connectors">
            Manage
          </Link>
        </div>
      </div>
    </div>
  );
}

export default function Settings() {
  const [me, setMe] = useState<any>(null);
  const [err, setErr] = useState("");
  const load = useCallback(async () => setMe(await api("/api/me")), []);
  useEffect(() => {
    load().catch((e) => setErr(e.message));
  }, [load]);

  async function patch(body: Record<string, unknown>) {
    setErr("");
    try {
      await api("/api/settings/tenant", { method: "PATCH", json: body });
    } catch (e) {
      setErr((e as Error).message);
    }
    await load();
  }

  if (!me) return <p className="note">{err || "Loading…"}</p>;
  const cap = me.spend.capUsd;
  return (
    <>
      <h1>Settings</h1>
      {err && <p className="err">{err}</p>}
      {me.plan === "trial" && (
        <div className="card">
          <h3>Trial</h3>
          <p className="note">Ends {fmtDay(me.trialEndsAt)}.</p>
          <p>
            Model spend {usd(me.spend.spentUsd)} of {usd(cap)}. Questions stop when the cap is reached.
          </p>
          <div className="meter" aria-hidden="true">
            <b style={{ width: `${Math.min(100, (100 * me.spend.spentUsd) / (cap || 1))}%` }} />
          </div>
        </div>
      )}
      <div className="card row" style={{ justifyContent: "space-between" }}>
        <div>
          <h3>Keep question text in the activity log</h3>
          <p className="note">
            Off by default: the log records who asked, when and which model answered, not what was asked.
          </p>
        </div>
        <label className="row" style={{ margin: 0, color: "var(--ink)" }}>
          <input
            type="checkbox"
            style={{ width: 20, minHeight: 20 }}
            checked={me.logPromptText}
            onChange={(e) => patch({ logPromptText: e.target.checked })}
          />
          {me.logPromptText ? "On" : "Off"}
        </label>
      </div>
      <div className="card row" style={{ justifyContent: "space-between" }}>
        <div>
          <h3>Allow general chat</h3>
          <p className="note">
            On Ask, people can also chat with the model without the documents (General), or have it answer generally
            when the documents don't cover a question (Documents first). General answers are labelled. Off: only answers
            from the documents, and existing general chats become read-only.
          </p>
        </div>
        <label className="row" style={{ margin: 0, color: "var(--ink)" }}>
          <input
            type="checkbox"
            aria-label="Allow general chat"
            style={{ width: 20, minHeight: 20 }}
            checked={me.allowGeneralChat}
            onChange={(e) => patch({ allowGeneralChat: e.target.checked })}
          />
          {me.allowGeneralChat ? "On" : "Off"}
        </label>
      </div>
      <div className="card row" style={{ justifyContent: "space-between" }}>
        <div>
          <h3>Allow memory</h3>
          <p className="note">
            People can let Ask remember short things from their chats (each person turns it on for themselves, on
            Profile → Memory, and sees, edits and deletes their own; nobody else sees them). Admins can do the same for
            a bot. Off: nothing is saved or used, and what is already saved stays until its owner deletes it.
          </p>
        </div>
        <label className="row" style={{ margin: 0, color: "var(--ink)" }}>
          <input
            type="checkbox"
            aria-label="Allow memory"
            style={{ width: 20, minHeight: 20 }}
            checked={me.allowMemory}
            onChange={(e) => patch({ allowMemory: e.target.checked })}
          />
          {me.allowMemory ? "On" : "Off"}
        </label>
      </div>
      <div className="card row" style={{ justifyContent: "space-between" }}>
        <div>
          <h3>Live blocks on pages</h3>
          <p className="note">
            Pages can hold tables and charts that read Data or a connector when opened, buttons that run a routine or
            ask a bot, and forms that add a row to a Data table or run a routine. Each runs with the permissions of the
            person who opens the page. Off: nothing on a page runs.
          </p>
        </div>
        <label className="row" style={{ margin: 0, color: "var(--ink)" }}>
          <input
            type="checkbox"
            aria-label="Live blocks on pages"
            style={{ width: 20, minHeight: 20 }}
            checked={me.allowLivePages}
            onChange={(e) => patch({ allowLivePages: e.target.checked })}
          />
          {me.allowLivePages ? "On" : "Off"}
        </label>
      </div>
      <div className="card row" style={{ justifyContent: "space-between" }}>
        <div>
          <h3>Import from other assistants</h3>
          <p className="note">
            Admins can bring a bot, its memory, chats and files over from a ChatGPT, Claude or Grok export, read on this
            server. Off: Import is not offered.
          </p>
        </div>
        <label className="row" style={{ margin: 0, color: "var(--ink)" }}>
          <input
            type="checkbox"
            aria-label="Import from other assistants"
            style={{ width: 20, minHeight: 20 }}
            checked={me.allowAssistantImport}
            onChange={(e) => patch({ allowAssistantImport: e.target.checked })}
          />
          {me.allowAssistantImport ? "On" : "Off"}
        </label>
      </div>
      <div className="card">
        <div className="row" style={{ justifyContent: "space-between" }}>
          <div>
            <h3>Share pages by link</h3>
            <p className="note">
              People can share a page with someone outside the workspace through an unguessable link, with an optional
              password and expiry{me.mode === "saas" ? " (on app.inferazo.com, links last at most 14 days)" : ""}. Off:
              no new links, and existing links stop opening.
            </p>
          </div>
          <label className="row" style={{ margin: 0, color: "var(--ink)" }}>
            <input
              type="checkbox"
              aria-label="Share pages by link"
              style={{ width: 20, minHeight: 20 }}
              checked={me.allowPageLinks}
              onChange={(e) => patch({ allowPageLinks: e.target.checked })}
            />
            {me.allowPageLinks ? "On" : "Off"}
          </label>
        </div>
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            const v = String(new FormData(e.currentTarget).get("reportEmailAllow") ?? "");
            patch({ reportEmailAllow: v.split(/[\s,]+/).filter(Boolean) });
          }}
        >
          <label htmlFor="reportEmailAllow" className="note" style={{ margin: 0 }}>
            Scheduled reports may also be emailed to (addresses or @domains outside the workspace)
          </label>
          <input
            id="reportEmailAllow"
            name="reportEmailAllow"
            placeholder="ana@client.example, @accountants.example"
            defaultValue={(me.reportEmailAllow ?? []).join(", ")}
            style={{ flex: 1 }}
          />
          <button type="submit" className="btn g">
            Save
          </button>
        </form>
      </div>
      <div className="card">
        <div className="row" style={{ justifyContent: "space-between" }}>
          <div>
            <h3>Allow web search</h3>
            <p className="note">
              Ask's Web switch and Deep research search the web through{" "}
              {me.mode === "saas" ? "our own search service" : "your own search service"} (SearXNG), which asks public
              search engines without anyone's name or account, and read the pages found. Answers link their sources.
              {me.webSearch?.available ? "" : " No search service is set up yet, so these don't show in Ask."}
            </p>
          </div>
          <label className="row" style={{ margin: 0, color: "var(--ink)" }}>
            <input
              type="checkbox"
              aria-label="Allow web search"
              style={{ width: 20, minHeight: 20 }}
              checked={me.allowWebSearch}
              onChange={(e) => patch({ allowWebSearch: e.target.checked })}
            />
            {me.allowWebSearch ? "On" : "Off"}
          </label>
        </div>
        <div className="row" style={{ justifyContent: "space-between" }}>
          <p className="note" style={{ margin: 0 }}>
            Bots can search the web and read pages, with the same search services and rules. Each bot can also be
            switched off in its settings.
          </p>
          <label className="row" style={{ margin: 0, color: "var(--ink)" }}>
            <input
              type="checkbox"
              aria-label="Bots can search the web"
              style={{ width: 20, minHeight: 20 }}
              checked={me.allowWebSearch && me.botWebSearch}
              disabled={!me.allowWebSearch || me.role === "member"}
              onChange={(e) => patch({ botWebSearch: e.target.checked })}
            />
            {me.allowWebSearch && me.botWebSearch ? "On" : "Off"}
          </label>
        </div>
        {me.mode === "onprem" && (
          <form
            className="row"
            onSubmit={(e) => {
              e.preventDefault();
              const v = new FormData(e.currentTarget).get("webSearchUrl");
              patch({ webSearchUrl: String(v ?? "").trim() || null });
            }}
          >
            <label htmlFor="webSearchUrl" className="note" style={{ margin: 0 }}>
              Your own SearXNG (optional)
            </label>
            <input
              id="webSearchUrl"
              name="webSearchUrl"
              placeholder="http://searxng:8080"
              defaultValue={me.webSearchUrl ?? ""}
              style={{ flex: 1 }}
            />
            <button type="submit" className="btn g">
              Save
            </button>
          </form>
        )}
        {me.role !== "member" && <SearchServices />}
      </div>
      <div className="card row" style={{ justifyContent: "space-between" }}>
        <div>
          <h3>Model sources</h3>
          <p className="note">Where answers come from, and which uses each source is allowed for.</p>
        </div>
        <Link className="btn g" href="/settings/models">
          Manage
        </Link>
      </div>
      {me.role !== "member" && (
        <div className="card row" style={{ justifyContent: "space-between" }}>
          <div>
            <h3>Permissions</h3>
            <p className="note">
              Review mode for what bots send, submit, buy or delete, in apps and on their computers: Ask every time,
              Auto-review by a second model, or Never ask, with your own Ask-first and Never-ask rules.
            </p>
          </div>
          <Link className="btn g" href="/settings/permissions">
            Manage
          </Link>
        </div>
      )}
      {me.role !== "member" && (
        <div className="card row" style={{ justifyContent: "space-between" }}>
          <div>
            <h3>Activity log: retention and forwarding</h3>
            <p className="note">
              How long the activity log is kept, and sending every entry to your security log system (syslog or a
              webhook) as it happens.
            </p>
          </div>
          <Link className="btn g" href="/settings/activity">
            Manage
          </Link>
        </div>
      )}
      {me.role !== "member" && (
        <div className="card row" style={{ justifyContent: "space-between" }}>
          <div>
            <h3>Vault</h3>
            <p className="note">
              Logins bots sign in with on their computers, payment cards (used only after you approve), contact info,
              API keys and secrets, and imports from Bitwarden, 1Password or CSV.
            </p>
          </div>
          <Link className="btn g" href="/settings/vault">
            Manage
          </Link>
        </div>
      )}
      {me.role !== "member" && (
        <div className="card row" style={{ justifyContent: "space-between" }} data-testid="settings-computer">
          <div>
            <h3>Bot's computer</h3>
            <p className="note">
              Bots use their own sandboxed computer from the chat. Past tasks and recordings, skills, signed-in sites
              and the sites it may open (this was Ask → Computers).
            </p>
          </div>
          <Link className="btn g" href="/settings/computer">
            Manage
          </Link>
        </div>
      )}
      {me.role !== "member" && (
        <div className="card row" style={{ justifyContent: "space-between" }} data-testid="settings-encryption">
          <div>
            <h3>Encryption</h3>
            <p className="note">
              Chats, files, memory, recordings and email stored encrypted, key rotation, and your own key in Vault or
              OpenBao.
            </p>
          </div>
          <Link className="btn g" href="/settings/encryption">
            Manage
          </Link>
        </div>
      )}
      {me.role !== "member" && (
        <div className="card row" style={{ justifyContent: "space-between" }}>
          <div>
            <h3>Single sign-on</h3>
            <p className="note">
              Sign in through Microsoft Entra ID, Okta or any OIDC provider, with roles from their groups; optionally
              require it for everyone.
            </p>
          </div>
          <Link className="btn g" href="/settings/sso">
            Manage
          </Link>
        </div>
      )}
      {me.role !== "member" && me.mode === "onprem" && (
        <div className="card row" style={{ justifyContent: "space-between" }}>
          <div>
            <h3>Remote access</h3>
            <p className="note">
              Use Inferazo and the phone web app outside the office: Off, Same network only, or Away from home through a
              tunnel your office controls. Devices, sign-in rules and remote sessions.
            </p>
          </div>
          <Link className="btn g" href="/settings/remote">
            Manage
          </Link>
        </div>
      )}
      {me.role !== "member" && (
        <div className="card row" style={{ justifyContent: "space-between" }}>
          <div>
            <h3>Automatic user setup (SCIM)</h3>
            <p className="note">
              Let Entra ID, Okta or another identity provider add, update and remove people here, with roles from their
              groups.
            </p>
          </div>
          <Link className="btn g" href="/settings/scim">
            Manage
          </Link>
        </div>
      )}
      {me.role !== "member" && <ConnectorSettings />}
      {me.role !== "member" && <ApiKeys />}
    </>
  );
}
