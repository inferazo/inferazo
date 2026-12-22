"use client";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { api, fmtDate } from "@/lib/client";
import { askConfirm } from "@/lib/in-page-dialog";

/**
 * Settings → Vault, like Grok Bot's: tabs All | Logins | Payments | Contact info | API keys & secrets, a search box and
 * Add item. Logins are what a bot's computer signs in with (the password never reaches a model); Payments are cards
 * people see and approve the use of (a bot never uses one by itself); the rest are filled in by name ({{vault:Name}}).
 * The Logins tab also lists the computers' saved browser sessions and the password-manager connections.
 */
type Kind = "login" | "payment" | "contact" | "api_key" | "secret";
type Tab = "all" | "logins" | "payments" | "contacts" | "keys";
interface Item {
  id: string;
  kind: Kind;
  name: string;
  note: string | null;
  fields: string[];
  bots: { id: string; name: string }[];
  useIn: string[];
  sites: string[];
  source: string;
  useCount: number;
  lastUsedAt: string | null;
  site: string | null;
  loginUrl: string | null;
  autoSubmit: boolean;
  linked: string | null;
  linkedName?: string | null;
  account?: string | null;
  display: Record<string, string>;
}
interface Session {
  id: string;
  bot: string;
  site: string;
  savedBy: string | null;
  expiresAt: string | null;
  expired: boolean;
}
interface Source {
  id: string;
  kind: string;
  name: string;
  server: string | null;
  ok: boolean;
}
interface PersonalLogin {
  id: string;
  site: string;
  owner: string | null;
  lastUsedAt: string | null;
}
type Switches = Record<
  "membersSaveLogins" | "membersApproveComputer" | "membersUseCards" | "botsSignInWithoutAsking",
  boolean
>;
/** Settings → Vault → Who can do what: the admin's switches (GET/PATCH /api/vault/settings). */
const SWITCHES: [keyof Switches, string, string][] = [
  [
    "membersSaveLogins",
    "Members can save their own logins",
    "From the chat's sign-in card. Each is that member's own: used only in computer tasks they start, never shown to anyone. Off: members sign in once, and their saved logins are kept but not used.",
  ],
  [
    "membersApproveComputer",
    "Members can approve computer steps for tasks they started",
    "Off: only admins approve steps on bots' computers.",
  ],
  [
    "membersUseCards",
    "Members can use saved payment cards with approval",
    "Off: a step that uses a saved card waits for an admin.",
  ],
  [
    "botsSignInWithoutAsking",
    "Bots may sign in without asking",
    'Honours each login\'s "Sign in without asking". Off: every sign-in waits for a person.',
  ],
];
interface Preview {
  source: string;
  rows: { index: number; kind: string; name: string; site: string | null; fields: string[] }[];
  skipped: { name: string; reason: string }[];
}

const TABS: [Tab, string][] = [
  ["all", "All"],
  ["logins", "Logins"],
  ["payments", "Payments"],
  ["contacts", "Contact info"],
  ["keys", "API keys & secrets"],
];
const IN_TAB: Record<Tab, Kind[]> = {
  all: ["login", "payment", "contact", "api_key", "secret"],
  logins: ["login"],
  payments: ["payment"],
  contacts: ["contact"],
  keys: ["api_key", "secret"],
};
const KIND_LABEL: Record<string, string> = {
  login: "Login",
  payment: "Payment card",
  api_key: "API key",
  secret: "Secret",
  contact: "Contact info",
};
const CONTACT_FIELDS = ["name", "company", "email", "phone", "address", "city", "postcode", "country"];
const PAYMENT_FIELDS: [string, string][] = [
  ["name", "Name on card"],
  ["number", "Card number"],
  ["expiry", "Expiry (MM/YY)"],
  ["cvc", "Security code"],
  ["address", "Billing address"],
  ["postcode", "Postcode"],
  ["country", "Country"],
];
const splitList = (s: string) =>
  s
    .split(/[\s,]+/)
    .map((x) => x.trim())
    .filter(Boolean);

function BotPicker({
  bots,
  value,
  onChange,
}: {
  bots: { id: string; name: string }[];
  value: string[];
  onChange: (v: string[]) => void;
}) {
  if (!bots.length) return <p className="note">No bots yet.</p>;
  return (
    <div className="row" style={{ flexWrap: "wrap", gap: 10 }}>
      {bots.map((b) => (
        <label key={b.id} className="row" style={{ gap: 4 }}>
          <input
            type="checkbox"
            checked={value.includes(b.id)}
            onChange={(e) => onChange(e.target.checked ? [...value, b.id] : value.filter((x) => x !== b.id))}
          />
          {b.name}
        </label>
      ))}
    </div>
  );
}

/** One row's second line: the account for a login, the card's last digits, a placeholder for the rest. */
function rowDetail(it: Item): string {
  if (it.kind === "login")
    return [
      it.account ?? (it.linked ? `from ${it.linkedName ?? "a password manager"}` : "saved login"),
      it.autoSubmit ? "signs in without asking" : "asks before signing in",
    ].join(" · ");
  if (it.kind === "payment")
    return `${it.display.brand ?? "Card"} ending ${it.display.last4 ?? "····"}${it.display.expiry ? ` · expires ${it.display.expiry}` : ""} · used only after you approve`;
  if (it.kind === "contact") return it.fields.join(", ");
  return `{{vault:${it.name}}}`;
}

/**
 * `available` false: this server never offers the vault. Otherwise the workspace's plan decides (GET /api/vault answers
 * available: false on the free trial). Until 21 Dec 2026 every Inferazo Cloud workspace was passed false here, so the
 * paid plans that include the vault could not open it.
 */
export function VaultView({
  privacy,
  available: offered,
  trialPrivacy,
}: {
  privacy: string;
  available: boolean;
  /** Shown instead of `privacy` when the plan does not include the vault. */
  trialPrivacy?: string;
}) {
  const [listed, setListed] = useState<boolean | null>(null);
  const available = offered && listed !== false;
  const [items, setItems] = useState<Item[] | null>(null);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [sources, setSources] = useState<Source[]>([]);
  const [personal, setPersonal] = useState<PersonalLogin[]>([]);
  const [switches, setSwitches] = useState<Switches | null>(null);
  const [bots, setBots] = useState<{ id: string; name: string }[]>([]);
  const [tab, setTab] = useState<Tab>("all");
  const [q, setQ] = useState("");
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");
  // Add / edit form
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<Item | null>(null);
  const [kind, setKind] = useState<Kind>("login");
  const [name, setName] = useState("");
  const [note, setNote] = useState("");
  const [value, setValue] = useState("");
  const [contact, setContact] = useState<Record<string, string>>({});
  const [payment, setPayment] = useState<Record<string, string>>({});
  const [site, setSite] = useState("");
  const [username, setUsername] = useState("");
  const [loginUrl, setLoginUrl] = useState("");
  const [autoSubmit, setAutoSubmit] = useState(false);
  const [pmSource, setPmSource] = useState("");
  const [pmItem, setPmItem] = useState("");
  const [botIds, setBotIds] = useState<string[]>([]);
  const [useIn, setUseIn] = useState("");
  const [sites, setSites] = useState("");
  // Password manager connection
  const [src, setSrc] = useState<Record<string, string> | null>(null);
  // Import
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [picked, setPicked] = useState<number[]>([]);
  const [importBots, setImportBots] = useState<string[]>([]);
  const [importUseIn, setImportUseIn] = useState("");

  const load = useCallback(async () => {
    const r = await api<{
      available: boolean;
      items: Item[];
      sessions?: Session[];
      sources?: Source[];
      personalLogins?: PersonalLogin[];
      switches?: Switches;
    }>("/api/vault");
    setListed(r.available);
    if (!r.available) return;
    setItems(r.items);
    setSessions(r.sessions ?? []);
    setSources(r.sources ?? []);
    setPersonal(r.personalLogins ?? []);
    setSwitches(r.switches ?? null);
    const b = await api<{ bots: { id: string; name: string }[] }>("/api/bots");
    setBots(b.bots.map((x) => ({ id: x.id, name: x.name })));
  }, []);
  useEffect(() => {
    if (offered) load().catch((e) => setErr(e.message));
  }, [offered, load]);

  function openForm(k: Kind, it: Item | null = null) {
    setEditing(it);
    setAdding(true);
    setKind(it?.kind ?? k);
    setName(it?.name ?? "");
    setNote(it?.note ?? "");
    setValue("");
    setContact({});
    setPayment({});
    setSite(it?.site ?? "");
    setUsername(it?.account ?? "");
    setLoginUrl(it?.loginUrl ?? "");
    setAutoSubmit(it?.autoSubmit ?? false);
    setPmSource("");
    setPmItem("");
    setBotIds(it?.bots.map((b) => b.id) ?? []);
    setUseIn(it?.useIn.join(", ") ?? "");
    setSites(it?.sites.join(", ") ?? "");
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setErr("");
    const body: Record<string, unknown> = { kind, note, botIds };
    if (name || !editing) body.name = name || (kind === "login" ? site : name);
    if (kind === "login") {
      Object.assign(body, { site, loginUrl, autoSubmit });
      if (pmSource) Object.assign(body, { source: pmSource, item: pmItem });
      else if (value || !editing) Object.assign(body, { username, password: value });
      else if (username !== (editing?.account ?? "")) body.username = username;
    } else if (kind === "payment") {
      if (!editing || Object.keys(payment).length) body.payment = payment;
      Object.assign(body, { useIn: splitList(useIn), sites: splitList(sites) });
    } else if (kind === "contact") {
      if (!editing || Object.keys(contact).length) body.contact = contact;
      Object.assign(body, { useIn: splitList(useIn), sites: splitList(sites) });
    } else {
      if (!editing || value) body.value = value;
      Object.assign(body, { useIn: splitList(useIn), sites: splitList(sites) });
    }
    try {
      if (editing) await api(`/api/vault/${editing.id}`, { method: "PATCH", json: body });
      else await api("/api/vault", { method: "POST", json: body });
      setMsg(
        kind === "login"
          ? `Saved the login for ${site}. The bots picked sign in with it on their computers.`
          : kind === "payment"
            ? "Saved the card. A bot uses it only in a step you approve."
            : `Saved "${name}". Bots write {{vault:${name}}} to use it.`,
      );
      setAdding(false);
      setEditing(null);
      await load();
    } catch (e) {
      setErr((e as Error).message);
    }
  }

  async function setItemBots(it: Item, ids: string[]) {
    try {
      await api(`/api/vault/${it.id}`, { method: "PATCH", json: { botIds: ids } });
      await load();
    } catch (e) {
      setErr((e as Error).message);
    }
  }

  async function remove(it: Item) {
    if (
      !(await askConfirm({
        message: `Remove "${it.name}" from the vault? Bots that use it will stop working with it.`,
        confirmLabel: "Remove",
        danger: true,
      }))
    )
      return;
    try {
      await api(`/api/vault/${it.id}`, { method: "DELETE" });
      await load();
    } catch (e) {
      setErr((e as Error).message);
    }
  }

  async function removeLogin(id: string, what: string) {
    if (!(await askConfirm({ message: `Remove ${what}?`, confirmLabel: "Remove", danger: true }))) return;
    try {
      await api(`/api/computers/logins/${id}`, { method: "DELETE" });
      await load();
    } catch (e) {
      setErr((e as Error).message);
    }
  }

  async function flip(k: keyof Switches, v: boolean) {
    setErr("");
    try {
      setSwitches(await api<Switches>("/api/vault/settings", { method: "PATCH", json: { [k]: v } }));
    } catch (e) {
      setErr((e as Error).message);
    }
  }

  async function connectSource(e: React.FormEvent) {
    e.preventDefault();
    if (!src) return;
    setErr("");
    try {
      await api("/api/computers/password-sources", { method: "POST", json: src });
      setSrc(null);
      setMsg("Connected. Pick its items when you add a login.");
      await load();
    } catch (e) {
      setErr((e as Error).message);
    }
  }

  async function sendImport(pick?: object) {
    if (!file) return;
    setErr("");
    const fd = new FormData();
    fd.append("file", file);
    if (pick) fd.append("pick", JSON.stringify(pick));
    try {
      const r = await api("/api/vault/import", { method: "POST", body: fd });
      if (pick) {
        setPreview(null);
        setFile(null);
        setMsg(
          `Imported ${r.saved}.${r.failed.length ? ` Not saved: ${r.failed.map((f: { name: string; reason: string }) => `${f.name} (${f.reason})`).join("; ")}.` : ""}`,
        );
        await load();
      } else {
        setPreview(r);
        setPicked(r.rows.map((x: { index: number }) => x.index));
      }
    } catch (e) {
      setErr((e as Error).message);
    }
  }

  const needle = q.trim().toLowerCase();
  const shown = (items ?? []).filter(
    (it) =>
      IN_TAB[tab].includes(it.kind) &&
      (!needle ||
        [it.name, it.site, it.account, it.note, it.display?.last4, ...it.bots.map((b) => b.name)]
          .filter(Boolean)
          .some((x) => String(x).toLowerCase().includes(needle))),
  );
  const addKind: Kind =
    tab === "payments" ? "payment" : tab === "contacts" ? "contact" : tab === "keys" ? "api_key" : "login";

  return (
    <>
      <p className="note">
        <Link href="/settings">Settings</Link> / Vault
      </p>
      <h1>Vault</h1>
      <p className="note">{listed === false && trialPrivacy ? trialPrivacy : privacy}</p>
      {!available || listed === null ? null : (
        <>
          {err && <p className="err">{err}</p>}
          {msg && <p className="note">{msg}</p>}
          <div className="row" role="tablist" aria-label="Vault" style={{ gap: 6, flexWrap: "wrap" }}>
            {TABS.map(([id, label]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={tab === id}
                className={`opt ${tab === id ? "on" : ""}`}
                onClick={() => setTab(id)}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="row" style={{ gap: 8, marginTop: 8 }}>
            <input
              type="search"
              aria-label="Search the vault"
              placeholder="Search"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              style={{ flex: 1 }}
            />
            <button type="button" className="btn" onClick={() => openForm(addKind)}>
              Add item
            </button>
          </div>
          {tab === "payments" && (
            <p className="note">
              Cards are kept for you to see and to approve their use: a bot never types or sends one by itself. Each use
              waits for your OK, whatever the review mode in <Link href="/settings/permissions">Permissions</Link>.
            </p>
          )}

          <div className="card">
            {items === null ? (
              <p className="note">Loading…</p>
            ) : shown.length === 0 ? (
              <p className="note">{needle ? "Nothing matches." : "Nothing here yet."}</p>
            ) : (
              <table className="tbl" data-testid="vault-items">
                <thead>
                  <tr>
                    <th>Item</th>
                    <th>Kind</th>
                    <th>Bots that may use it</th>
                    <th>Used</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {shown.map((it) => (
                    <tr key={it.id}>
                      <td>
                        <b>{it.kind === "login" ? (it.site ?? it.name) : it.name}</b>
                        {it.kind === "login" && it.name !== it.site && <span className="note"> · {it.name}</span>}
                        <div className="note">{rowDetail(it)}</div>
                        {it.note && <div className="note">{it.note}</div>}
                      </td>
                      <td>{KIND_LABEL[it.kind] ?? it.kind}</td>
                      <td>
                        <BotPicker bots={bots} value={it.bots.map((b) => b.id)} onChange={(v) => setItemBots(it, v)} />
                      </td>
                      <td className="note">
                        {it.useCount} {it.lastUsedAt ? `· last ${fmtDate(it.lastUsedAt)}` : ""}
                      </td>
                      <td>
                        <span className="row">
                          <button type="button" className="btn g" onClick={() => openForm(it.kind, it)}>
                            Edit
                          </button>
                          <button type="button" className="btn g" onClick={() => remove(it)}>
                            Remove
                          </button>
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>

          {adding && (
            <form className="card" onSubmit={save} data-testid="vault-form">
              <h3>{editing ? `Edit ${KIND_LABEL[kind]?.toLowerCase()}` : "Add item"}</h3>
              {!editing && (
                <select value={kind} onChange={(e) => setKind(e.target.value as Kind)} aria-label="Kind">
                  <option value="login">Login (a bot signs in with it on its computer)</option>
                  <option value="payment">Payment card (used only after you approve)</option>
                  <option value="contact">Contact info (for forms)</option>
                  <option value="api_key">API key</option>
                  <option value="secret">Secret (an account number, a PIN)</option>
                </select>
              )}
              {kind === "login" ? (
                <>
                  <div className="row" style={{ gap: 8, flexWrap: "wrap", marginTop: 8 }}>
                    <input
                      aria-label="Site"
                      placeholder="Site, e.g. accounts.google.com"
                      value={site}
                      onChange={(e) => setSite(e.target.value)}
                    />
                    <input
                      aria-label="Username or email"
                      placeholder="Username or email"
                      autoComplete="off"
                      value={username}
                      onChange={(e) => setUsername(e.target.value)}
                    />
                    <input
                      aria-label="Password"
                      type="password"
                      autoComplete="new-password"
                      placeholder={editing ? "New password (blank keeps it)" : "Password (never shown again)"}
                      value={value}
                      onChange={(e) => setValue(e.target.value)}
                    />
                  </div>
                  {sources.length > 0 && (
                    <div className="row" style={{ gap: 8, flexWrap: "wrap", marginTop: 8 }}>
                      <select value={pmSource} onChange={(e) => setPmSource(e.target.value)} aria-label="Password from">
                        <option value="">Password kept here</option>
                        {sources.map((s) => (
                          <option key={s.id} value={s.kind}>
                            Fetched from {s.name} at each sign-in
                          </option>
                        ))}
                      </select>
                      {pmSource && (
                        <input
                          aria-label="Item"
                          placeholder={pmSource === "1password" ? "vault id/item id" : "item id"}
                          value={pmItem}
                          onChange={(e) => setPmItem(e.target.value)}
                        />
                      )}
                    </div>
                  )}
                  <input
                    aria-label="Sign-in address"
                    placeholder="Sign-in page address (optional)"
                    value={loginUrl}
                    onChange={(e) => setLoginUrl(e.target.value)}
                    style={{ marginTop: 8, width: "100%" }}
                  />
                  <label className="row" style={{ gap: 6, marginTop: 8 }}>
                    <input type="checkbox" checked={autoSubmit} onChange={(e) => setAutoSubmit(e.target.checked)} />
                    Sign in without asking
                  </label>
                  <p className="note">
                    The site must be one the bots' computers may open. The password goes straight into the sign-in page:
                    no model, step log or activity entry ever holds it.
                  </p>
                </>
              ) : (
                <div className="row" style={{ gap: 8, flexWrap: "wrap", marginTop: 8 }}>
                  <input
                    aria-label="Name"
                    placeholder={kind === "payment" ? "Name, e.g. Company card" : "Name, e.g. Stripe key"}
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                  />
                  <input
                    aria-label="Note"
                    placeholder="Note for bots (optional)"
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                  />
                </div>
              )}
              {kind === "contact" && (
                <div className="row" style={{ gap: 8, flexWrap: "wrap", marginTop: 8 }}>
                  {CONTACT_FIELDS.map((f) => (
                    <input
                      key={f}
                      aria-label={f}
                      placeholder={editing ? `${f} (blank keeps all)` : f}
                      value={contact[f] ?? ""}
                      onChange={(e) => setContact({ ...contact, [f]: e.target.value })}
                    />
                  ))}
                </div>
              )}
              {kind === "payment" && (
                <div className="row" style={{ gap: 8, flexWrap: "wrap", marginTop: 8 }}>
                  {PAYMENT_FIELDS.map(([f, label]) => (
                    <input
                      key={f}
                      aria-label={label}
                      placeholder={label}
                      autoComplete="off"
                      type={f === "number" || f === "cvc" ? "password" : "text"}
                      value={payment[f] ?? ""}
                      onChange={(e) => setPayment({ ...payment, [f]: e.target.value })}
                    />
                  ))}
                </div>
              )}
              {(kind === "api_key" || kind === "secret") && (
                <input
                  type="password"
                  aria-label="Value"
                  autoComplete="off"
                  placeholder={editing ? "New value (blank keeps it)" : "Value (never shown again)"}
                  value={value}
                  onChange={(e) => setValue(e.target.value)}
                  style={{ marginTop: 8, width: "100%" }}
                />
              )}
              <p className="note">
                {kind === "login" ? "Bots that sign in with it" : "Bots that may use it"}
                {kind === "payment" ? " (each use waits for your OK)" : ""}
              </p>
              <BotPicker bots={bots} value={botIds} onChange={setBotIds} />
              {kind !== "login" && (
                <div className="row" style={{ gap: 8, flexWrap: "wrap", marginTop: 8 }}>
                  <input
                    aria-label="Connectors"
                    placeholder="Connectors it may be sent to (handles, comma separated)"
                    value={useIn}
                    onChange={(e) => setUseIn(e.target.value)}
                    style={{ flex: 1 }}
                  />
                  <input
                    aria-label="Sites"
                    placeholder="Sites a computer may type it on (optional)"
                    value={sites}
                    onChange={(e) => setSites(e.target.value)}
                    style={{ flex: 1 }}
                  />
                </div>
              )}
              <div className="row" style={{ marginTop: 8 }}>
                <button type="submit" className="btn">
                  Save to the vault
                </button>
                <button
                  type="button"
                  className="btn g"
                  onClick={() => {
                    setAdding(false);
                    setEditing(null);
                  }}
                >
                  Cancel
                </button>
              </div>
            </form>
          )}

          {(tab === "all" || tab === "logins") && (
            <div className="card" data-testid="vault-sessions">
              <h3>Signed in on a bot's computer</h3>
              <p className="note">
                When you take over a bot's computer, sign in to a site and give it back with "keep signed in", the
                computer keeps that session here (cookies only; never shown).
              </p>
              {sessions.length === 0 ? (
                <p className="note">None.</p>
              ) : (
                sessions.map((s) => (
                  <div key={s.id} className="row" style={{ justifyContent: "space-between", padding: "4px 0" }}>
                    <span>
                      <b>{s.site}</b>
                      <span className="note">
                        {" "}
                        · {s.bot}
                        {s.savedBy ? ` · saved by ${s.savedBy}` : ""}
                        {s.expired ? " · expired" : s.expiresAt ? ` · until ${fmtDate(s.expiresAt)}` : ""}
                      </span>
                    </span>
                    <button
                      type="button"
                      className="btn g"
                      onClick={() => removeLogin(s.id, `the saved session for ${s.site}`)}
                    >
                      Remove
                    </button>
                  </div>
                ))
              )}
              <h3>Members' own logins</h3>
              <p className="note">
                Saved by members from the chat's sign-in card, each used only in computer tasks its owner starts. You
                see that they exist, never what is in them.
                {switches && !switches.membersSaveLogins ? " Not used while members' own logins are off." : ""}
              </p>
              {personal.length === 0 ? (
                <p className="note">None.</p>
              ) : (
                personal.map((p) => (
                  <div key={p.id} className="row" style={{ justifyContent: "space-between", padding: "4px 0" }}>
                    <span>
                      <b>{p.site}</b>
                      <span className="note">
                        {" "}
                        · {p.owner ?? "a member"}
                        {p.lastUsedAt ? ` · last used ${fmtDate(p.lastUsedAt)}` : ""}
                      </span>
                    </span>
                    <button
                      type="button"
                      className="btn g"
                      onClick={async () => {
                        if (
                          !(await askConfirm({
                            message: `Remove ${p.owner ?? "this member"}'s login for ${p.site}?`,
                            confirmLabel: "Remove",
                            danger: true,
                          }))
                        )
                          return;
                        try {
                          await api(`/api/vault/${p.id}`, { method: "DELETE" });
                          await load();
                        } catch (e) {
                          setErr((e as Error).message);
                        }
                      }}
                    >
                      Remove
                    </button>
                  </div>
                ))
              )}
              <h3>Password managers</h3>
              <p className="note">
                Bitwarden / Vaultwarden or 1Password Connect: a login can fetch its password from there at each sign-in.
                Nothing of it is kept here.
              </p>
              {sources.map((s) => (
                <div key={s.id} className="row" style={{ justifyContent: "space-between", padding: "4px 0" }}>
                  <span>
                    <b>{s.name}</b>
                    <span className="note">
                      {s.server ? ` · ${s.server}` : ""}
                      {s.ok ? "" : " · cannot be opened: connect it again"}
                    </span>
                  </span>
                  <button type="button" className="btn g" onClick={() => removeLogin(s.id, s.name)}>
                    Disconnect
                  </button>
                </div>
              ))}
              {src ? (
                <form onSubmit={connectSource} className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                  <select
                    aria-label="Password manager"
                    value={src.kind}
                    onChange={(e) => setSrc({ kind: e.target.value })}
                  >
                    <option value="bitwarden">Bitwarden / Vaultwarden</option>
                    <option value="1password">1Password Connect</option>
                  </select>
                  {src.kind === "bitwarden" ? (
                    <>
                      <input
                        aria-label="Server address"
                        placeholder="https://vault.example.org"
                        value={src.serverUrl ?? ""}
                        onChange={(e) => setSrc({ ...src, serverUrl: e.target.value })}
                      />
                      <input
                        aria-label="client_id"
                        placeholder="client_id (user.…)"
                        value={src.clientId ?? ""}
                        onChange={(e) => setSrc({ ...src, clientId: e.target.value })}
                      />
                      <input
                        aria-label="client_secret"
                        type="password"
                        placeholder="client_secret"
                        value={src.clientSecret ?? ""}
                        onChange={(e) => setSrc({ ...src, clientSecret: e.target.value })}
                      />
                      <input
                        aria-label="Master password"
                        type="password"
                        placeholder="Master password"
                        value={src.masterPassword ?? ""}
                        onChange={(e) => setSrc({ ...src, masterPassword: e.target.value })}
                      />
                    </>
                  ) : (
                    <>
                      <input
                        aria-label="Connect address"
                        placeholder="https://op-connect.example.org"
                        value={src.connectUrl ?? ""}
                        onChange={(e) => setSrc({ ...src, connectUrl: e.target.value })}
                      />
                      <input
                        aria-label="Connect token"
                        type="password"
                        placeholder="Connect token"
                        value={src.token ?? ""}
                        onChange={(e) => setSrc({ ...src, token: e.target.value })}
                      />
                    </>
                  )}
                  <button type="submit" className="btn">
                    Connect
                  </button>
                  <button type="button" className="btn g" onClick={() => setSrc(null)}>
                    Cancel
                  </button>
                </form>
              ) : (
                <button type="button" className="btn g" onClick={() => setSrc({ kind: "bitwarden" })}>
                  Connect a password manager
                </button>
              )}
            </div>
          )}

          {switches && (
            <div className="card" data-testid="vault-switches">
              <h3>Who can do what</h3>
              {SWITCHES.map(([k, label, says]) => (
                <label key={k} className="row" style={{ gap: 8, alignItems: "flex-start", padding: "4px 0" }}>
                  <input
                    type="checkbox"
                    aria-label={label}
                    checked={switches[k]}
                    onChange={(e) => flip(k, e.target.checked)}
                  />
                  <span>
                    {label}
                    <span className="note" style={{ display: "block" }}>
                      {says}
                    </span>
                  </span>
                </label>
              ))}
            </div>
          )}

          <div className="card">
            <h3>Import</h3>
            <p className="note">
              A CSV (name, kind, value, note), a Bitwarden export (unencrypted .json or .csv) or a 1Password export
              (.1pux or .csv). The file is read on this server and not kept. You pick what to save.
            </p>
            <div className="row" style={{ gap: 8 }}>
              <input
                type="file"
                accept=".csv,.json,.1pux"
                onChange={(e) => {
                  setFile(e.target.files?.[0] ?? null);
                  setPreview(null);
                }}
              />
              <button type="button" className="btn g" disabled={!file} onClick={() => sendImport()}>
                Preview
              </button>
            </div>
            {preview && (
              <div data-testid="vault-import-preview" style={{ marginTop: 8 }}>
                <table className="tbl">
                  <tbody>
                    {preview.rows.map((r) => (
                      <tr key={r.index}>
                        <td>
                          <input
                            type="checkbox"
                            aria-label={`Import ${r.name}`}
                            checked={picked.includes(r.index)}
                            onChange={(e) =>
                              setPicked(e.target.checked ? [...picked, r.index] : picked.filter((x) => x !== r.index))
                            }
                          />
                        </td>
                        <td>{r.name}</td>
                        <td>{KIND_LABEL[r.kind] ?? r.kind}</td>
                        <td className="note">{r.site ?? r.fields.join(", ")}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {preview.skipped.length > 0 && (
                  <p className="note">Skipped: {preview.skipped.map((s) => `${s.name} (${s.reason})`).join("; ")}</p>
                )}
                <p className="note">Bots that may use them (a login is shared with every bot picked)</p>
                <BotPicker bots={bots} value={importBots} onChange={setImportBots} />
                <input
                  placeholder="Connectors they may be sent to (handles, comma separated)"
                  value={importUseIn}
                  onChange={(e) => setImportUseIn(e.target.value)}
                  style={{ marginTop: 8, width: "100%" }}
                />
                <button
                  type="button"
                  className="btn"
                  style={{ marginTop: 8 }}
                  disabled={!picked.length}
                  onClick={() => sendImport({ indices: picked, botIds: importBots, useIn: splitList(importUseIn) })}
                >
                  Save {picked.length} to the vault
                </button>
              </div>
            )}
          </div>
        </>
      )}
    </>
  );
}
