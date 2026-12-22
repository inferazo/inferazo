"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { api } from "@/lib/client";
import { OffHere } from "../../on-your-server";

/**
 * Connect an app (S.connectwizard). The office's own admin creates the app keys in the office's own
 * Microsoft Entra or Google Cloud account, following these steps; sign-in then goes from the provider
 * straight to this server, so no outside company (Inferazo included) ever holds a working credential.
 */
type Tab = "ms" | "gw" | "im" | "fs" | "biz" | "sl" | "apps";
const TABS: [Tab, string][] = [
  ["ms", "Microsoft 365"],
  ["gw", "Google Workspace"],
  ["biz", "Business apps"],
  ["im", "Own mail server (IMAP)"],
  ["fs", "Folder on the server"],
  ["sl", "Slack"],
  ["apps", "Other apps"],
];
/** Our own connectors for business apps, in the Business apps tab (the rest have their own tabs). */
const OWN_TABS = new Set(["microsoft", "google"]);

function Copy({ label, value }: { label: string; value: string }) {
  const [done, setDone] = useState(false);
  return (
    <>
      <label>{label}</label>
      <div className="copyf">
        <code>{value}</code>
        <button
          type="button"
          className="btn g small"
          onClick={async () => {
            await navigator.clipboard?.writeText(value).catch(() => {});
            setDone(true);
          }}
        >
          {done ? "Copied" : "Copy"}
        </button>
      </div>
    </>
  );
}

function Steps({ names, at, go }: { names: string[]; at: number; go: (n: number) => void }) {
  return (
    <div className="steps">
      {names.map((n, i) => (
        <button key={n} type="button" aria-pressed={i + 1 === at} onClick={() => go(i + 1)}>
          {i + 1} {n}
        </button>
      ))}
    </div>
  );
}

const MS_PERMS: [string, string, string][] = [
  ["Mail.ReadWrite (or Mail.ReadWrite.Shared for a shared mailbox)", "read mail and save drafts", "Needed for mail"],
  ["offline_access", "lets the server renew access itself", "Needed"],
  ["User.Read", "see who signed in", "Needed"],
  ["Calendars.Read (Calendars.ReadWrite to create events)", "free/busy and events", "Calendar"],
  ["Files.Read.All", "read OneDrive and SharePoint files", "Files"],
  [
    "Sites.Read.All (Sites.ReadWrite.All to change files and lists)",
    "SharePoint sites, libraries and lists",
    "SharePoint",
  ],
  ["Mail.Send (.Shared)", "send replies (a person still approves)", "Leave off"],
];

const GW_PERMS: [string, string, string][] = [
  ["gmail.modify", "read mail, labels and save drafts", "Needed for mail"],
  ["calendar.events.readonly + calendar.freebusy", "events and free/busy (calendar.events to create)", "Calendar"],
  ["drive.readonly", "read Drive files", "Files"],
  ["spreadsheets.readonly (spreadsheets to change) + drive.metadata.readonly", "Google Sheets", "Sheets"],
  ["contacts.readonly (contacts to change)", "Google Contacts", "Contacts"],
];

const MAILBOX_KINDS = new Set(["outlook_mail", "outlook_calendar", "gmail", "google_calendar"]);

function OAuthWizard({ provider, data, reload }: { provider: "microsoft" | "google"; data: any; reload: () => void }) {
  const router = useRouter();
  const ms = provider === "microsoft";
  const [step, setStep] = useState(1);
  const [keys, setKeys] = useState({ clientId: "", clientSecret: "", directoryId: "" });
  const [what, setWhat] = useState({ mailbox: "", name: "" });
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const saved = data.apps.find((a: any) => a.provider === provider);
  const redirect = data.redirectUris[provider] as string;
  const names = ms
    ? ["Register the app", "Permissions", "Paste the keys", "Connect and test"]
    : ["Create the project", "Consent and scopes", "Paste the keys", "Connect and test"];

  async function saveKeys() {
    setErr("");
    setBusy(true);
    try {
      await api("/api/connectors/apps", { method: "PUT", json: { provider, ...keys } });
      setKeys({ clientId: "", clientSecret: "", directoryId: "" });
      reload();
      setStep(4);
    } catch (e) {
      setErr((e as Error).message);
    }
    setBusy(false);
  }

  async function connect(kind: string, label: string) {
    setErr("");
    setBusy(true);
    try {
      const r = await api("/api/connectors", {
        method: "POST",
        json: {
          kind,
          name: what.name || (what.mailbox && kind.endsWith("mail") ? what.mailbox : label),
          config: what.mailbox && MAILBOX_KINDS.has(kind) ? { mailbox: what.mailbox } : {},
        },
      });
      if (r.authorizeUrl) window.location.href = r.authorizeUrl;
      else router.push(`/connectors/${r.id}`);
    } catch (e) {
      setErr((e as Error).message);
      setBusy(false);
    }
  }

  return (
    <>
      <p className="note">
        Step {step} of 4 · about 15 minutes in total · done by the office's own{" "}
        {ms ? "Global Admin" : "Workspace super admin"}
        {saved && " · app keys already saved"}
      </p>
      <Steps names={names} at={step} go={setStep} />
      {err && <p className="err">{err}</p>}
      {step === 1 && ms && (
        <>
          <p>
            In a new tab, open <b>entra.microsoft.com → Applications → App registrations → New registration</b> and
            enter:
          </p>
          <Copy label="Name" value="Inferazo office server" />
          <Copy
            label="Supported account types"
            value="Accounts in this organizational directory only (single tenant)"
          />
          <Copy label="Redirect URI (platform: Web)" value={redirect} />
          <p className="note" style={{ marginTop: 10 }}>
            The redirect goes to this server, so Microsoft hands the sign-in straight to it. Single-tenant internal apps
            need no Microsoft review.
          </p>
        </>
      )}
      {step === 1 && !ms && (
        <>
          <p>
            Open <b>console.cloud.google.com</b> in the office's Workspace organisation: create a project, then under{" "}
            <b>APIs &amp; Services → Library</b> enable the <b>Gmail API</b>, <b>Google Calendar API</b> and{" "}
            <b>Google Drive API</b>, <b>Google Sheets API</b> and <b>People API</b> (only the ones you will use).
          </p>
          <Copy label="Project name" value="Inferazo office server" />
          <p className="note" style={{ marginTop: 10 }}>
            Personal @gmail.com accounts can't create an Internal app; Google would expire their sign-in every 7 days.
            Use the IMAP tab with an app password for those.
          </p>
        </>
      )}
      {step === 2 && (
        <>
          {ms ? (
            <p>
              In the new app: <b>API permissions → Add a permission → Microsoft Graph → Delegated</b>, tick only what
              you will use, then click <b>Grant admin consent</b>:
            </p>
          ) : (
            <p>
              <b>OAuth consent screen</b>: user type <b>Internal</b>. Then{" "}
              <b>Credentials → Create credentials → OAuth client ID</b>, type <b>Web application</b>, with this redirect
              URI:
            </p>
          )}
          {!ms && <Copy label="Authorised redirect URI" value={redirect} />}
          <table style={{ marginTop: 10 }}>
            <tbody>
              {(ms ? MS_PERMS : GW_PERMS).map(([p, why, need]) => (
                <tr key={p}>
                  <td>
                    <b>{p}</b>
                  </td>
                  <td className="note">{why}</td>
                  <td>
                    <span className={`pill ${need === "Leave off" ? "rd" : "ok"}`}>{need}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="note" style={{ marginTop: 10 }}>
            Least permission: the server reads and saves drafts. Sending stays off unless you switch it on per
            connector, and even then each bot needs it granted, with a daily limit.
          </p>
        </>
      )}
      {step === 3 && (
        <>
          <p>
            {ms ? (
              <>
                On the app's <b>Overview</b> page copy the two IDs; under{" "}
                <b>Certificates &amp; secrets → New client secret</b> make a secret (24 months) and copy its value once.
              </>
            ) : (
              <>Copy the new OAuth client's ID and secret.</>
            )}
          </p>
          <label htmlFor="cid">{ms ? "Application (client) ID" : "Client ID"}</label>
          <input
            id="cid"
            value={keys.clientId}
            onChange={(e) => setKeys({ ...keys, clientId: e.target.value })}
            autoComplete="off"
          />
          {ms && (
            <>
              <label htmlFor="dir">Directory (tenant) ID</label>
              <input
                id="dir"
                value={keys.directoryId}
                onChange={(e) => setKeys({ ...keys, directoryId: e.target.value })}
                autoComplete="off"
              />
            </>
          )}
          <label htmlFor="sec">Client secret {ms ? "value" : ""}</label>
          <input
            id="sec"
            type="password"
            value={keys.clientSecret}
            onChange={(e) => setKeys({ ...keys, clientSecret: e.target.value })}
            autoComplete="off"
          />
          <p className="note" style={{ marginTop: 10 }}>
            Stored encrypted on the server only and never shown again.
          </p>
          <button
            type="button"
            className="btn"
            disabled={busy || !keys.clientId || !keys.clientSecret}
            onClick={saveKeys}
          >
            Save keys
          </button>
        </>
      )}
      {step === 4 && (
        <>
          {!saved && <p className="am">Save the app keys in step 3 first.</p>}
          <p>Pick what to connect. You sign in once with the account that owns it; then the server runs its checks.</p>
          <label htmlFor="mb">Shared mailbox or calendar (optional)</label>
          <input
            id="mb"
            placeholder={
              ms ? "support@yourfirm.example — empty for the signed-in account" : "empty: the signed-in account"
            }
            value={what.mailbox}
            disabled={!ms}
            onChange={(e) => setWhat({ ...what, mailbox: e.target.value })}
          />
          <label htmlFor="nm">Name in Inferazo (optional)</label>
          <input id="nm" value={what.name} onChange={(e) => setWhat({ ...what, name: e.target.value })} />
          <div className="row" style={{ marginTop: 12 }}>
            {(ms
              ? [
                  ["outlook_mail", "Outlook mail"],
                  ["outlook_calendar", "Outlook calendar"],
                  ["onedrive", "OneDrive files"],
                  ["sharepoint", "SharePoint sites"],
                ]
              : [
                  ["gmail", "Gmail"],
                  ["google_calendar", "Google Calendar"],
                  ["google_drive", "Google Drive"],
                  ["google_sheets", "Google Sheets"],
                  ["google_contacts", "Google Contacts"],
                ]
            ).map(([k, l]) => (
              <button
                key={k}
                type="button"
                className="btn"
                disabled={busy || !saved}
                onClick={() => connect(k as string, l as string)}
              >
                Connect {l}
              </button>
            ))}
          </div>
          <p className="note" style={{ marginTop: 10 }}>
            Checks after sign-in: token from {ms ? "login.microsoftonline.com" : "Google"} straight to this server, one
            message or event read, sending not permitted unless chosen. Results show on the connector's page and in the
            Activity log.
          </p>
        </>
      )}
      <div className="row" style={{ marginTop: 16 }}>
        {step < 4 && step !== 3 && (
          <button type="button" className="btn" onClick={() => setStep(step + 1)}>
            {step === 1 ? "I registered it: next" : "Consent granted: next"}
          </button>
        )}
        <Link className="btn g" href="/connectors">
          Back to connectors
        </Link>
      </div>
    </>
  );
}

function ImapForm({ saas }: { saas: boolean }) {
  const router = useRouter();
  const [f, setF] = useState({
    name: "",
    address: "",
    user: "",
    password: "",
    imapHost: "",
    imapPort: "993",
    imapTls: true,
    smtpHost: "",
    smtpPort: "465",
    smtpTls: true,
    allowPlain: false,
  });
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const set = (k: string, v: unknown) => setF({ ...f, [k]: v });
  async function save() {
    setErr("");
    setBusy(true);
    try {
      const { password, name, ...config } = f;
      const r = await api("/api/connectors", {
        method: "POST",
        json: {
          kind: "imap",
          name: name || f.address || f.user,
          config: { ...config, user: f.user || f.address, imapPort: Number(f.imapPort), smtpPort: Number(f.smtpPort) },
          secrets: { password },
        },
      });
      router.push(`/connectors/${r.id}?test=1`);
    } catch (e) {
      setErr((e as Error).message);
      setBusy(false);
    }
  }
  return (
    <>
      <p className="note">
        For offices that run their own mail server, or personal accounts with an app password.
        {saas
          ? " On app.inferazo.com the mail is read over an encrypted connection to our server."
          : " With the mail server and Inferazo both in the office, the mail stays in the building."}
      </p>
      {err && <p className="err">{err}</p>}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(220px,1fr))", gap: "0 16px" }}>
        <div>
          <label htmlFor="ad">Email address</label>
          <input
            id="ad"
            value={f.address}
            onChange={(e) => set("address", e.target.value)}
            placeholder="support@yourfirm.example"
          />
        </div>
        <div>
          <label htmlFor="us">Sign-in name (if not the address)</label>
          <input id="us" value={f.user} onChange={(e) => set("user", e.target.value)} />
        </div>
        <div>
          <label htmlFor="pw">Password or app password</label>
          <input
            id="pw"
            type="password"
            value={f.password}
            onChange={(e) => set("password", e.target.value)}
            autoComplete="off"
          />
        </div>
        <div>
          <label htmlFor="ih">IMAP server</label>
          <input
            id="ih"
            value={f.imapHost}
            onChange={(e) => set("imapHost", e.target.value)}
            placeholder="mail.yourfirm.example"
          />
        </div>
        <div>
          <label htmlFor="ip">IMAP port</label>
          <input id="ip" value={f.imapPort} onChange={(e) => set("imapPort", e.target.value)} />
        </div>
        <div>
          <label htmlFor="sh">SMTP server (empty: this mailbox never sends)</label>
          <input id="sh" value={f.smtpHost} onChange={(e) => set("smtpHost", e.target.value)} />
        </div>
        <div>
          <label htmlFor="sp">SMTP port</label>
          <input id="sp" value={f.smtpPort} onChange={(e) => set("smtpPort", e.target.value)} />
        </div>
      </div>
      <div style={{ marginTop: 12 }}>
        <label className="check">
          <input type="checkbox" checked={f.imapTls} onChange={(e) => set("imapTls", e.target.checked)} /> IMAP over TLS
        </label>
        <label className="check">
          <input type="checkbox" checked={f.smtpTls} onChange={(e) => set("smtpTls", e.target.checked)} /> SMTP over TLS
        </label>
        {!saas && (
          <label className="check">
            <input type="checkbox" checked={f.allowPlain} onChange={(e) => set("allowPlain", e.target.checked)} /> Allow
            an unencrypted connection (office network only)
          </label>
        )}
      </div>
      <input
        aria-label="Name in Inferazo"
        placeholder="Name in Inferazo (optional)"
        value={f.name}
        onChange={(e) => set("name", e.target.value)}
        style={{ marginTop: 12, maxWidth: 360 }}
      />
      <div className="row" style={{ marginTop: 12 }}>
        <button
          type="button"
          className="btn"
          disabled={busy || !f.imapHost || !f.password || !(f.user || f.address)}
          onClick={save}
        >
          Save and test
        </button>
        <Link className="btn g" href="/connectors">
          Back to connectors
        </Link>
      </div>
    </>
  );
}

function FolderForm({ kind }: { kind: any }) {
  const router = useRouter();
  const [root, setRoot] = useState("/mnt/office");
  const [name, setName] = useState("");
  const [err, setErr] = useState("");
  return (
    <OffHere off={!kind?.allowed} reason={kind?.reason}>
      <p className="note">
        A folder on the server, or a network share (SMB/NFS) mounted into it: set OFFICE_FILES_DIR in the install's .env
        and it appears at /mnt/office. Read-only: the AI can list, search and read text files, never change them.
      </p>
      {err && <p className="err">{err}</p>}
      <label htmlFor="root">Folder</label>
      <input id="root" name="root" value={root} onChange={(e) => setRoot(e.target.value)} />
      <label htmlFor="fname">Name in Inferazo</label>
      <input
        id="fname"
        name="name"
        value={name}
        onChange={(e) => setName(e.target.value)}
        placeholder="Office file server"
      />
      <button
        type="button"
        className="btn"
        style={{ marginTop: 12 }}
        onClick={async () => {
          try {
            const r = await api("/api/connectors", {
              method: "POST",
              json: { kind: "local_files", name: name || root, config: { root } },
            });
            router.push(`/connectors/${r.id}?test=1`);
          } catch (e) {
            setErr((e as Error).message);
          }
        }}
      >
        Save and test
      </button>
    </OffHere>
  );
}

function CatalogForm({ data, only }: { data: any; only?: string }) {
  const router = useRouter();
  const entries = data.catalog.filter((e: any) => !only || e.id === only);
  const [pick, setPick] = useState<string>(() => {
    const want = typeof window === "undefined" ? null : new URLSearchParams(window.location.search).get("app");
    return entries.find((x: any) => x.id === want)?.id ?? entries[0]?.id ?? "";
  });
  const [vals, setVals] = useState<Record<string, string>>({});
  const [name, setName] = useState("");
  const [err, setErr] = useState("");
  const e = entries.find((x: any) => x.id === pick);
  if (!e) return null;
  return (
    <>
      {!only && (
        <>
          <label htmlFor="cat">App</label>
          <select id="cat" name="app" value={pick} onChange={(x) => setPick(x.target.value)}>
            {entries.map((x: any) => (
              <option key={x.id} value={x.id}>
                {x.name} · {x.repo} · {x.licence}
              </option>
            ))}
          </select>
        </>
      )}
      <p className="note" style={{ marginTop: 10 }}>
        {e.repo} · {e.licence} · {e.stars.toLocaleString()} stars · last change {e.lastPush} · tested by us: {e.tested}
      </p>
      <p>
        <b>Where the key comes from:</b> {e.keysFrom}
      </p>
      {!e.allowed ? (
        // No greyed form here: the keys would go nowhere. Say where it runs instead.
        <p className="am">
          <b>Runs on your own server.</b> {e.reason?.replace(/^Runs on your own server:\s*/i, "")}{" "}
          <a href="https://inferazo.com/contact.html" target="_blank" rel="noreferrer">
            Book an install
          </a>
        </p>
      ) : (
        <>
          {err && <p className="err">{err}</p>}
          {e.env.map((v: any) => (
            <div key={v.name}>
              <label htmlFor={v.name}>
                {v.label} {v.required ? "" : "(optional)"}
              </label>
              <input
                id={v.name}
                name={v.name}
                type={v.secret ? "password" : "text"}
                placeholder={v.default ?? ""}
                value={vals[v.name] ?? ""}
                onChange={(x) => setVals({ ...vals, [v.name]: x.target.value })}
                autoComplete="off"
              />
            </div>
          ))}
          <label htmlFor="cname">Name in Inferazo</label>
          <input id="cname" name="name" value={name} onChange={(x) => setName(x.target.value)} placeholder={e.name} />
          <button
            type="button"
            className="btn"
            style={{ marginTop: 12 }}
            onClick={async () => {
              try {
                const r = await api("/api/connectors", {
                  method: "POST",
                  json: { kind: "external", catalogId: e.id, name: name || e.name, secrets: { env: vals } },
                });
                router.push(`/connectors/${r.id}?test=1`);
              } catch (x) {
                setErr((x as Error).message);
              }
            }}
          >
            Save and start it
          </button>
          <p className="note" style={{ marginTop: 10 }}>
            It starts with read-only tools for everyone; give bots more on the connector's page.
          </p>
        </>
      )}
    </>
  );
}

/**
 * Our own connectors for business apps (HubSpot, Salesforce, CalDAV, CardDAV, Nextcloud, Jira, Linear, Notion, Airtable,
 * Zendesk): the app's own setup steps, then either its fields (a token or an app password, typed here) or a sign-in
 * with the office's own OAuth app. Changes stay off until Allow changes is turned on on the connector's page.
 */
function BusinessForm({ data, reload }: { data: any; reload: () => void }) {
  const router = useRouter();
  const kinds = data.kinds.filter((k: any) => k.setup && !(k.auth === "oauth" && OWN_TABS.has(k.provider)));
  const [pick, setPick] = useState<string>(() => {
    const q = typeof window === "undefined" ? null : new URLSearchParams(window.location.search);
    const want = q?.get("app") ?? (q?.get("provider") === "hs" ? "hubspot" : null);
    return kinds.find((x: any) => x.kind === want)?.kind ?? kinds[0]?.kind ?? "";
  });
  const [vals, setVals] = useState<Record<string, string>>({});
  const [keys, setKeys] = useState({ clientId: "", clientSecret: "", directoryId: "" });
  const [name, setName] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const k = kinds.find((x: any) => x.kind === pick);
  if (!k) return <p className="note">No business apps here.</p>;
  const oauth = k.auth === "oauth";
  const saved = oauth && data.apps.some((a: any) => a.provider === k.provider);
  const fields: any[] = k.fields;
  async function connect(withToken: boolean) {
    setErr("");
    setBusy(true);
    try {
      const secrets: Record<string, string> = {};
      const config: Record<string, string> = {};
      for (const f of fields) {
        const v = (vals[f.key] ?? "").trim();
        if (!v) continue;
        if (f.secret) secrets[f.key] = v;
        else config[f.key] = v;
      }
      if (withToken && k.tokenField) secrets[k.tokenField.key] = (vals[k.tokenField.key] ?? "").trim();
      const r = await api("/api/connectors", {
        method: "POST",
        json: { kind: k.kind, name: name || k.label, config, ...(Object.keys(secrets).length ? { secrets } : {}) },
      });
      if (r.authorizeUrl) window.location.href = r.authorizeUrl;
      else router.push(`/connectors/${r.id}?test=1`);
    } catch (e) {
      setErr((e as Error).message);
      setBusy(false);
    }
  }
  async function saveKeys() {
    setErr("");
    setBusy(true);
    try {
      await api("/api/connectors/apps", { method: "PUT", json: { provider: k.provider, ...keys } });
      setKeys({ clientId: "", clientSecret: "", directoryId: "" });
      reload();
    } catch (e) {
      setErr((e as Error).message);
    }
    setBusy(false);
  }
  const input = (f: any) => (
    <div key={f.key}>
      <label htmlFor={`b-${f.key}`}>
        {f.label} {f.required ? "" : "(optional)"}
      </label>
      <input
        id={`b-${f.key}`}
        name={f.key}
        type={f.secret ? "password" : f.type === "email" ? "email" : "text"}
        placeholder={f.placeholder ?? ""}
        value={vals[f.key] ?? ""}
        onChange={(x) => setVals({ ...vals, [f.key]: x.target.value })}
        autoComplete="off"
      />
      {f.help && <p className="note">{f.help}</p>}
    </div>
  );
  return (
    <>
      <label htmlFor="biz">App</label>
      <select
        id="biz"
        name="app"
        value={pick}
        onChange={(x) => {
          setPick(x.target.value);
          setVals({});
          setErr("");
        }}
      >
        {kinds.map((x: any) => (
          <option key={x.kind} value={x.kind}>
            {x.label}
          </option>
        ))}
      </select>
      <table style={{ marginTop: 12 }}>
        <tbody>
          <tr>
            <td>Where</td>
            <td>{k.setup.where}</td>
          </tr>
          <tr>
            <td>Steps</td>
            <td>
              <ol style={{ margin: 0, paddingLeft: 18 }}>
                {k.setup.steps.map((s: string) => (
                  <li key={s}>{s}</li>
                ))}
              </ol>
            </td>
          </tr>
          <tr>
            <td>Permissions</td>
            <td>{k.setup.permissions}</td>
          </tr>
          <tr>
            <td>Who</td>
            <td>{k.setup.who}</td>
          </tr>
          <tr>
            <td>Guide</td>
            <td>
              <code>docs/admin/connectors/{k.setup.doc}</code>
            </td>
          </tr>
        </tbody>
      </table>
      {!k.allowed ? (
        <p className="am" style={{ marginTop: 12 }}>
          <b>Runs on your own server.</b> {k.reason}
        </p>
      ) : (
        <>
          {err && <p className="err">{err}</p>}
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(240px,1fr))", gap: "0 16px" }}>
            {fields.map(input)}
          </div>
          {oauth && (
            <div className="card" style={{ marginTop: 12 }}>
              <h4>Sign in with the office's own app</h4>
              {!saved ? (
                <>
                  <Copy label="Redirect (callback) URL" value={data.redirectUris[k.provider]} />
                  <label htmlFor="b-cid">Client ID</label>
                  <input
                    id="b-cid"
                    value={keys.clientId}
                    autoComplete="off"
                    onChange={(e) => setKeys({ ...keys, clientId: e.target.value })}
                  />
                  <label htmlFor="b-sec">Client secret</label>
                  <input
                    id="b-sec"
                    type="password"
                    value={keys.clientSecret}
                    autoComplete="off"
                    onChange={(e) => setKeys({ ...keys, clientSecret: e.target.value })}
                  />
                  {k.provider === "salesforce" && (
                    <>
                      <label htmlFor="b-host">Login address</label>
                      <input
                        id="b-host"
                        placeholder="login.salesforce.com (test.salesforce.com for a sandbox, or your My Domain)"
                        value={keys.directoryId}
                        autoComplete="off"
                        onChange={(e) => setKeys({ ...keys, directoryId: e.target.value })}
                      />
                    </>
                  )}
                  <button
                    type="button"
                    className="btn g"
                    style={{ marginTop: 10 }}
                    disabled={busy || !keys.clientId || !keys.clientSecret}
                    onClick={saveKeys}
                  >
                    Save app keys
                  </button>
                </>
              ) : (
                <p className="note">The app keys are saved (encrypted). Each connection signs in once.</p>
              )}
              <button
                type="button"
                className="btn"
                style={{ marginTop: 10 }}
                disabled={busy || !saved}
                onClick={() => connect(false)}
              >
                Sign in and connect
              </button>
            </div>
          )}
          {k.tokenField && (
            <div className="card" style={{ marginTop: 12 }}>
              <h4>{oauth ? "Or paste a private app token" : "Token"}</h4>
              {input({ ...k.tokenField, required: true })}
              <button
                type="button"
                className="btn"
                style={{ marginTop: 10 }}
                disabled={busy || !(vals[k.tokenField.key] ?? "").trim()}
                onClick={() => connect(true)}
              >
                Save and test
              </button>
            </div>
          )}
          <label htmlFor="b-name">Name in Inferazo</label>
          <input id="b-name" value={name} placeholder={k.label} onChange={(e) => setName(e.target.value)} />
          {!oauth && !k.tokenField && (
            <button
              type="button"
              className="btn"
              style={{ marginTop: 12 }}
              disabled={busy}
              onClick={() => connect(false)}
            >
              Save and test
            </button>
          )}
          <p className="note" style={{ marginTop: 10 }}>
            It connects read-only. To let bots change things, turn on Allow changes on the connector's page
            {oauth ? " and sign in again" : ""}; sending, deleting and other risky changes still wait for a person.
          </p>
        </>
      )}
      <div className="row" style={{ marginTop: 16 }}>
        <Link className="btn g" href="/connectors">
          Back to connectors
        </Link>
      </div>
    </>
  );
}

export default function ConnectWizard() {
  const [tab, setTab] = useState<Tab>("ms");
  const [data, setData] = useState<any>(null);
  const [err, setErr] = useState("");
  const load = useCallback(async () => {
    const [c, a] = await Promise.all([api("/api/connectors"), api("/api/connectors/apps")]);
    setData({ ...c, ...a });
  }, []);
  useEffect(() => {
    const p = new URLSearchParams(window.location.search).get("provider");
    if (p === "hs") setTab("biz");
    else if (p && TABS.some(([k]) => k === p)) setTab(p as Tab);
    load().catch((e) => setErr(e.message));
  }, [load]);
  if (!data) return <p className="note">{err || "Loading…"}</p>;
  const saas = data.mode === "saas";
  const title = TABS.find(([k]) => k === tab)?.[1];

  return (
    <>
      <h1>Connect an app: {title}</h1>
      <div className="steps" role="tablist">
        {TABS.map(([k, n]) => (
          <button key={k} type="button" role="tab" aria-selected={k === tab} onClick={() => setTab(k)}>
            {n}
          </button>
        ))}
      </div>
      {tab === "ms" && <OAuthWizard provider="microsoft" data={data} reload={load} />}
      {tab === "gw" && <OAuthWizard provider="google" data={data} reload={load} />}
      {tab === "im" && <ImapForm saas={saas} />}
      {tab === "fs" && <FolderForm kind={data.kinds.find((k: any) => k.kind === "local_files")} />}
      {tab === "biz" && <BusinessForm data={data} reload={load} />}
      {tab === "sl" && (
        <>
          <table>
            <tbody>
              <tr>
                <td>Where</td>
                <td>api.slack.com/apps → Create app → from scratch, in the office's workspace</td>
              </tr>
              <tr>
                <td>Steps</td>
                <td>Add bot scopes, install to the workspace, copy the bot token</td>
              </tr>
              <tr>
                <td>Permissions</td>
                <td>chat:write for one channel, channels:history only if needed</td>
              </tr>
              <tr>
                <td>Who</td>
                <td>A Slack workspace admin; no review</td>
              </tr>
            </tbody>
          </table>
          <CatalogForm data={data} only="slack" />
        </>
      )}
      {tab === "apps" && <CatalogForm data={data} />}
    </>
  );
}
