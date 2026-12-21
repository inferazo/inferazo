"use client";
import { useCallback, useEffect, useState } from "react";
import { api, fmtDate } from "@/lib/client";

type Provider = "teams" | "slack" | "whatsapp" | "telegram" | "github";
const NAMES: Record<Provider, string> = {
  slack: "Slack",
  teams: "Microsoft Teams",
  whatsapp: "WhatsApp",
  telegram: "Telegram",
  github: "GitHub",
};
const GH_EVENTS: [string, string][] = [
  ["mention", "@mentions in comments"],
  ["issue_opened", "New issues"],
  ["labeled", "Labels added"],
];
const ENDPOINT: Record<string, string> = {
  messaging: "Messaging endpoint",
  events: "Event Subscriptions Request URL",
  interactivity: "Interactivity Request URL",
  webhook: "Webhook URL",
};

interface Conn {
  id: string;
  provider: Provider;
  name: string;
  enabled: boolean;
  hasSecrets: boolean;
  config: {
    appId?: string;
    msTenantId?: string;
    teamId?: string;
    botUserId?: string;
    socketMode?: boolean;
    approvers: string[];
    defaultBotId?: string;
    phoneNumberId?: string;
    templateName?: string;
    templateLang?: string;
    botUsername?: string;
    polling?: boolean;
    githubAppId?: string;
    githubSlug?: string;
    githubApiUrl?: string;
  };
  endpoints: Record<string, string>;
  askers: "members" | "anyone";
}
interface RepoSettings {
  events: string[];
  labels: string[];
  replies: "ask" | "post";
}
interface Person {
  id: string;
  connectionId: string;
  externalUser: string;
  externalLabel: string;
  userId: string;
  source: string;
  email: string;
  name: string;
}
interface Link {
  id: string;
  connectionId: string;
  externalChannel: string;
  label: string;
  roomId: string;
  botId: string | null;
  settings?: Partial<RepoSettings>;
}
interface Page {
  mode: "saas" | "onprem";
  canEdit: boolean;
  connections: Conn[];
  links: Link[];
  events: {
    id: string;
    connectionId: string;
    status: string;
    reason: string | null;
    externalChannel: string;
    text: string;
    createdAt: string;
  }[];
  rooms: { id: string; slug: string; title: string }[];
  people: Person[];
  members: { userId: string; email: string; name: string }[];
}

const STATUS: Record<string, string> = {
  started: "Working",
  waiting_approval: "Waiting for approval",
  answered: "Answered",
  failed: "Failed",
  refused: "Not answered",
  linked: "Account linked",
};

/** Bots › Chat apps (Teams, Slack, WhatsApp, Telegram): connect an app, map channels to rooms, choose approvers. */
export default function ChatChannels() {
  const [p, setP] = useState<Page | null>(null);
  const [bots, setBots] = useState<{ id: string; name: string }[]>([]);
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");
  const [form, setForm] = useState<Record<string, string | boolean>>({ provider: "slack" });
  const load = useCallback(async () => {
    const [x, b] = await Promise.all([api("/api/chat"), api("/api/bots")]);
    setP(x);
    setBots(b.bots);
  }, []);
  useEffect(() => {
    load().catch((e) => setErr(e.message));
  }, [load]);
  async function act(fn: () => Promise<unknown>, ok?: string) {
    setErr("");
    setMsg("");
    try {
      await fn();
      if (ok) setMsg(ok);
      await load();
    } catch (e) {
      setErr((e as Error).message);
    }
  }
  if (!p) return <p className="note">{err || "Loading…"}</p>;
  const field = (k: string, label: string, placeholder = "", type = "text") => (
    <>
      <label htmlFor={`f-${k}`}>{label}</label>
      <input
        id={`f-${k}`}
        name={k}
        type={type}
        autoComplete="off"
        placeholder={placeholder}
        value={String(form[k] ?? "")}
        onChange={(e) => setForm({ ...form, [k]: e.target.value })}
      />
    </>
  );
  return (
    <>
      <h2>Chat apps</h2>
      <p className="note">
        Talk to bots from Microsoft Teams, Slack, WhatsApp or Telegram, and start them from GitHub. Map a channel, group
        or repository to a room: an @mention of the app there is answered by the room's bot, and direct messages go to
        the default bot. People are linked to workspace members, and on Slack, Teams and GitHub only linked members can
        ask. Anything the bot must not do on its own (send, submit, buy, delete) waits for approval: the buttons go only
        to someone who may decide (an admin, or the member who asked), everyone else gets a link to Inferazo. Each app
        is your own (your own Slack app, Azure Bot, Meta app, Telegram bot or GitHub App); the setup guide is
        docs/guides/chat-apps.md.
      </p>
      {err && <p className="err">{err}</p>}
      {msg && <p className="ok">{msg}</p>}

      {p.connections.map((c) => {
        const links = p.links.filter((l) => l.connectionId === c.id);
        return (
          <div className="card" key={c.id}>
            <h3>
              {c.name} <span className="pill">{NAMES[c.provider]}</span>{" "}
              {!c.enabled && <span className="pill">off</span>}
            </h3>
            {Object.entries(c.endpoints).map(([k, v]) =>
              (c.provider === "slack" && c.config.socketMode) || c.provider === "telegram" ? null : (
                <p key={k} className="note">
                  {ENDPOINT[k] ?? k}: <code>{v}</code>
                </p>
              ),
            )}
            {c.provider === "slack" && c.config.socketMode && (
              <p className="note">Socket Mode: the worker connects out to Slack; no public URL is needed.</p>
            )}
            {p.canEdit && (c.provider === "slack" || c.provider === "teams") && (
              <p className="note">
                <a className="btn g" href={`/api/chat/${c.id}/manifest`} download>
                  {c.provider === "slack" ? "Download the Slack app manifest" : "Download the Teams app package"}
                </a>{" "}
                {c.provider === "slack"
                  ? "Create the app from it (api.slack.com/apps › Create New App › From a manifest): scopes, events and addresses are filled in."
                  : "Upload it in Teams (Apps › Manage your apps › Upload an app); the bot id is this connection's app id."}
              </p>
            )}
            {c.provider === "github" && (
              <p className="note">
                GitHub App {c.config.githubSlug ? <code>@{c.config.githubSlug}</code> : null} (App ID{" "}
                {c.config.githubAppId}). The bot answers only on the repositories below, only to linked members, and
                posts on GitHub only with its github_app tools.
              </p>
            )}
            {c.provider === "telegram" && (
              <p className="note">
                {c.config.botUsername ? <>Bot: @{c.config.botUsername}. </> : null}
                {c.config.polling
                  ? "Long polling: the worker asks Telegram for new messages; no public URL is needed."
                  : "Telegram sends messages to this server's webhook (registered for you, with a secret token)."}{" "}
                In groups the bot answers only when mentioned, replied to, or sent /ask.
              </p>
            )}
            {c.provider === "whatsapp" && (
              <p className="note">
                WhatsApp only lets a business reply freely within 24 hours of the person's last message. After that only
                an approved template message can be sent:{" "}
                {c.config.templateName
                  ? `late answers go out as the template "${c.config.templateName}".`
                  : "no template is set, so a late answer is not sent (it stays in Inferazo). Set one below."}
              </p>
            )}
            {!c.hasSecrets && <p className="err">Secrets are missing; add them below.</p>}
            <p className="note">
              Who can ask: {c.askers === "members" ? "linked members only" : "anyone who can message the app"}
              {c.config.approvers.length ? <> · Also approve: {c.config.approvers.join(", ")}</> : null} · Default bot:{" "}
              {bots.find((b) => b.id === c.config.defaultBotId)?.name ?? "none"}
            </p>
            {p.canEdit && (
              <ConnEditor
                c={c}
                bots={bots}
                onSave={(b) => act(() => api(`/api/chat/${c.id}`, { method: "PATCH", json: b }), "Saved.")}
                onDelete={() => act(() => api(`/api/chat/${c.id}`, { method: "DELETE" }), "Disconnected.")}
              />
            )}
            <h4>
              {c.provider === "whatsapp"
                ? "WhatsApp chats go to the default bot"
                : c.provider === "github"
                  ? "Repositories"
                  : "Channels mapped to rooms"}
            </h4>
            <table>
              <tbody>
                {links.map((l) => (
                  <tr key={l.id}>
                    <td>{l.label || l.externalChannel}</td>
                    <td>#{p.rooms.find((r) => r.id === l.roomId)?.slug}</td>
                    <td>{bots.find((b) => b.id === l.botId)?.name ?? "default bot"}</td>
                    {c.provider === "github" && (
                      <td>
                        <RepoEditor
                          l={l}
                          canEdit={p.canEdit}
                          onSave={(settings) =>
                            act(
                              () => api(`/api/chat/${c.id}/links/${l.id}`, { method: "PATCH", json: { settings } }),
                              "Saved.",
                            )
                          }
                        />
                      </td>
                    )}
                    <td>
                      {p.canEdit && (
                        <button
                          type="button"
                          className="btn g"
                          onClick={() => act(() => api(`/api/chat/${c.id}/links/${l.id}`, { method: "DELETE" }))}
                        >
                          Remove
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {p.canEdit && c.provider !== "whatsapp" && (
              <LinkForm
                c={c}
                rooms={p.rooms}
                bots={bots}
                onAdd={(b) => act(() => api(`/api/chat/${c.id}/links`, { method: "POST", json: b }), "Mapped.")}
              />
            )}
            {c.provider !== "whatsapp" && c.provider !== "telegram" && (
              <People
                c={c}
                people={p.people.filter((x) => x.connectionId === c.id)}
                members={p.members}
                canEdit={p.canEdit}
                onAdd={(b) => act(() => api(`/api/chat/${c.id}/people`, { method: "POST", json: b }), "Linked.")}
                onRemove={(id) => act(() => api(`/api/chat/${c.id}/people/${id}`, { method: "DELETE" }), "Unlinked.")}
              />
            )}
          </div>
        );
      })}

      {p.canEdit && (
        <div className="card">
          <h3>Connect</h3>
          <div>
            {(["slack", "teams", "whatsapp", "telegram", "github"] as const).map((k) => (
              <button
                key={k}
                type="button"
                className={`opt ${form.provider === k ? "on" : ""}`}
                onClick={() => setForm({ provider: k })}
              >
                {NAMES[k]}
              </button>
            ))}
          </div>
          {form.provider === "whatsapp" ? (
            <>
              {field("phoneNumberId", "Phone number ID (WhatsApp › API Setup in your Meta app)", "1098765432101")}
              {field(
                "accessToken",
                "Access token (a System User token with whatsapp_business_messaging)",
                "",
                "password",
              )}
              {field("appSecret", "App secret (App settings › Basic), to check Meta's signature", "", "password")}
              {field(
                "verifyToken",
                "Verify token (any words; type the same in Meta's webhook settings)",
                "",
                "password",
              )}
              {field(
                "templateName",
                "Template for answers after 24 hours (optional; one body variable)",
                "answer_ready",
              )}
              <p className="note">
                WhatsApp's 24-hour rule: free replies and buttons only within 24 hours of the person's last message;
                later only this approved template is sent, with the answer as its variable.
              </p>
            </>
          ) : form.provider === "telegram" ? (
            <>
              {field("botToken", "Bot token from @BotFather", "123456789:AA…", "password")}
              {p.mode === "onprem" && (
                <div>
                  <button
                    type="button"
                    className={`opt ${form.polling ? "on" : ""}`}
                    onClick={() => setForm({ ...form, polling: !form.polling })}
                  >
                    Long polling (no public URL; behind a firewall)
                  </button>
                </div>
              )}
            </>
          ) : form.provider === "github" ? (
            <>
              <p className="note">
                Make a GitHub App (your organization's Settings › Developer settings › GitHub Apps › New). Webhook URL:
                you get it after connecting. Permissions: Issues and Pull requests read and write, Metadata read.
                Events: Issues, Issue comment, Pull request, Pull request review comment. Install it on the repositories
                the bot may work on.
              </p>
              {field("githubAppId", "App ID", "123456")}
              {field("githubSlug", "The app's name in its address (github.com/apps/<this>)", "acme-office-bot")}
              <label htmlFor="f-privateKey">Private key (open the downloaded .pem file and paste all of it)</label>
              <textarea
                id="f-privateKey"
                name="privateKey"
                rows={4}
                autoComplete="off"
                spellCheck={false}
                placeholder="-----BEGIN RSA PRIVATE KEY-----"
                value={String(form.privateKey ?? "")}
                onChange={(e) => setForm({ ...form, privateKey: e.target.value })}
              />
              {field(
                "webhookSecret",
                "Webhook secret (any long random words; type the same in GitHub)",
                "",
                "password",
              )}
              {p.mode === "onprem" &&
                field(
                  "githubApiUrl",
                  "GitHub Enterprise Server API address (leave empty for github.com)",
                  "https://github.acme.example/api/v3",
                )}
            </>
          ) : form.provider === "teams" ? (
            <>
              {field("appId", "Microsoft App ID (from the Azure Bot)", "00000000-0000-0000-0000-000000000000")}
              {field("appPassword", "Client secret of that app", "", "password")}
              {field("msTenantId", "Your Microsoft Entra tenant ID", "00000000-0000-0000-0000-000000000000")}
            </>
          ) : (
            <>
              {field("botToken", "Bot User OAuth Token", "xoxb-…", "password")}
              {field("signingSecret", "Signing Secret", "", "password")}
              {field("botUserId", "The app's bot user ID", "U0123ABCD")}
              {p.mode === "onprem" && (
                <>
                  <div>
                    <button
                      type="button"
                      className={`opt ${form.socketMode ? "on" : ""}`}
                      onClick={() => setForm({ ...form, socketMode: !form.socketMode })}
                    >
                      Socket Mode (no public URL; behind a firewall)
                    </button>
                  </div>
                  {form.socketMode && field("appToken", "App-Level Token (connections:write)", "xapp-…", "password")}
                </>
              )}
            </>
          )}
          {form.provider !== "github" &&
            field(
              "approvers",
              "Also may press Approve (user ids, comma separated; admins and the asker are linked below instead)",
              form.provider === "teams"
                ? "Entra object ids"
                : form.provider === "whatsapp"
                  ? "Phone numbers with country code, digits only (254700000001)"
                  : form.provider === "telegram"
                    ? "Telegram user ids (numbers)"
                    : "U0123ABCD, U0456EFGH",
            )}
          <label htmlFor="f-defaultBotId">Default bot (direct messages)</label>
          <select
            id="f-defaultBotId"
            value={String(form.defaultBotId ?? "")}
            onChange={(e) => setForm({ ...form, defaultBotId: e.target.value })}
          >
            <option value="">none</option>
            {bots.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
          </select>
          <div className="row" style={{ marginTop: 12 }}>
            <button
              type="button"
              className="btn"
              onClick={() =>
                act(
                  async () => {
                    const r = await api("/api/chat", { method: "POST", json: form });
                    setForm({ provider: form.provider ?? "slack" });
                    if (r.connection?.setupError) throw new Error(`Connected, but: ${r.connection.setupError}`);
                  },
                  form.provider === "telegram"
                    ? "Connected."
                    : "Connected. Paste the URLs shown into the app's settings.",
                )
              }
            >
              Connect
            </button>
          </div>
        </div>
      )}

      <h3 style={{ marginTop: 22 }}>Recent messages</h3>
      <table>
        <tbody>
          {p.events.map((e) => (
            <tr key={e.id}>
              <td>{fmtDate(e.createdAt)}</td>
              <td>{e.externalChannel || "direct message"}</td>
              <td>{e.text.slice(0, 200)}</td>
              <td>
                <span className="pill">{STATUS[e.status] ?? e.status}</span>
                {e.reason && <span className="note"> {e.reason}</span>}
              </td>
            </tr>
          ))}
          {!p.events.length && (
            <tr>
              <td className="note">Nothing yet.</td>
            </tr>
          )}
        </tbody>
      </table>
    </>
  );
}

function ConnEditor({
  c,
  bots,
  onSave,
  onDelete,
}: {
  c: Conn;
  bots: { id: string; name: string }[];
  onSave: (b: Record<string, unknown>) => void;
  onDelete: () => void;
}) {
  const [approvers, setApprovers] = useState(c.config.approvers.join(", "));
  const [bot, setBot] = useState(c.config.defaultBotId ?? "");
  const [tpl, setTpl] = useState(c.config.templateName ?? "");
  const [askers, setAskers] = useState(c.askers);
  return (
    <div className="row" style={{ flexWrap: "wrap", gap: 8 }}>
      {c.provider !== "github" && (
        <select aria-label="Who can ask" value={askers} onChange={(e) => setAskers(e.target.value as typeof askers)}>
          <option value="members">Only linked members can ask</option>
          <option value="anyone">Anyone who can message the app can ask</option>
        </select>
      )}
      {c.provider === "whatsapp" && (
        <input
          aria-label="Template after 24 hours"
          name="templateName"
          value={tpl}
          placeholder="Template after 24 hours"
          onChange={(e) => setTpl(e.target.value)}
        />
      )}
      {c.provider !== "github" && (
        <input
          aria-label="Approvers"
          name="approvers"
          value={approvers}
          placeholder="Also approve (user ids)"
          onChange={(e) => setApprovers(e.target.value)}
        />
      )}
      <select aria-label="Default bot" value={bot} onChange={(e) => setBot(e.target.value)}>
        <option value="">no default bot</option>
        {bots.map((b) => (
          <option key={b.id} value={b.id}>
            {b.name}
          </option>
        ))}
      </select>
      <button
        type="button"
        className="btn g"
        onClick={() =>
          onSave({
            ...(c.provider !== "github" ? { approvers, askers } : {}),
            defaultBotId: bot || null,
            ...(c.provider === "whatsapp" ? { templateName: tpl } : {}),
          })
        }
      >
        Save
      </button>
      <button type="button" className="btn g" onClick={() => onSave({ enabled: !c.enabled })}>
        {c.enabled ? "Turn off" : "Turn on"}
      </button>
      <button type="button" className="btn g" onClick={onDelete}>
        Disconnect
      </button>
    </div>
  );
}

function LinkForm({
  c,
  rooms,
  bots,
  onAdd,
}: {
  c: Conn;
  rooms: { id: string; slug: string }[];
  bots: { id: string; name: string }[];
  onAdd: (b: Record<string, unknown>) => void;
}) {
  const [ch, setCh] = useState("");
  const [label, setLabel] = useState("");
  const [room, setRoom] = useState(rooms[0]?.id ?? "");
  const [bot, setBot] = useState("");
  const [events, setEvents] = useState<string[]>(["mention"]);
  const [labels, setLabels] = useState("");
  const [replies, setReplies] = useState<"ask" | "post">("ask");
  const gh = c.provider === "github";
  return (
    <div className="row" style={{ flexWrap: "wrap", gap: 8 }}>
      <input
        aria-label={gh ? "Repository" : "Channel id"}
        name="externalChannel"
        value={ch}
        placeholder={
          gh
            ? "owner/repository"
            : c.provider === "slack"
              ? "Channel id (C0123ABCD)"
              : c.provider === "telegram"
                ? "Group chat id (-100…)"
                : "Channel id (19:…@thread.tacv2)"
        }
        onChange={(e) => setCh(e.target.value)}
      />
      <input
        aria-label="Label"
        name="label"
        value={label}
        placeholder="#general"
        onChange={(e) => setLabel(e.target.value)}
      />
      <select aria-label="Room" value={room} onChange={(e) => setRoom(e.target.value)}>
        {rooms.map((r) => (
          <option key={r.id} value={r.id}>
            #{r.slug}
          </option>
        ))}
      </select>
      <select aria-label="Bot" value={bot} onChange={(e) => setBot(e.target.value)}>
        <option value="">default bot</option>
        {bots.map((b) => (
          <option key={b.id} value={b.id}>
            {b.name}
          </option>
        ))}
      </select>
      {gh && (
        <>
          {GH_EVENTS.map(([k, t]) => (
            <button
              key={k}
              type="button"
              className={`opt ${events.includes(k) ? "on" : ""}`}
              onClick={() => setEvents(events.includes(k) ? events.filter((x) => x !== k) : [...events, k])}
            >
              {t}
            </button>
          ))}
          {events.includes("labeled") && (
            <input
              aria-label="Labels that start the bot"
              name="labels"
              value={labels}
              placeholder="Labels, comma separated (ask-bot)"
              onChange={(e) => setLabels(e.target.value)}
            />
          )}
          <select aria-label="Replies" value={replies} onChange={(e) => setReplies(e.target.value as "ask" | "post")}>
            <option value="ask">A person approves each reply first</option>
            <option value="post">The bot posts replies without asking</option>
          </select>
        </>
      )}
      <button
        type="button"
        className="btn g"
        onClick={() =>
          onAdd({
            externalChannel: ch,
            label,
            roomId: room,
            botId: bot || null,
            ...(gh ? { settings: { events, labels: labels.split(",").map((x) => x.trim()), replies } } : {}),
          })
        }
      >
        {gh ? "Add repository" : "Map channel"}
      </button>
    </div>
  );
}

function RepoEditor({ l, canEdit, onSave }: { l: Link; canEdit: boolean; onSave: (s: RepoSettings) => void }) {
  const cur: RepoSettings = {
    events: l.settings?.events ?? ["mention"],
    labels: l.settings?.labels ?? [],
    replies: l.settings?.replies === "post" ? "post" : "ask",
  };
  const [open, setOpen] = useState(false);
  const [events, setEvents] = useState(cur.events);
  const [labels, setLabels] = useState(cur.labels.join(", "));
  const [replies, setReplies] = useState(cur.replies);
  const words = `${GH_EVENTS.filter(([k]) => cur.events.includes(k))
    .map(([, t]) => t)
    .join(", ")}${cur.labels.length ? ` (${cur.labels.join(", ")})` : ""} · ${
    cur.replies === "post" ? "replies post without asking" : "a person approves replies"
  }`;
  if (!open || !canEdit)
    return (
      <span className="note">
        {words}{" "}
        {canEdit && (
          <button type="button" className="btn g" onClick={() => setOpen(true)}>
            Change
          </button>
        )}
      </span>
    );
  return (
    <span className="row" style={{ flexWrap: "wrap", gap: 6 }}>
      {GH_EVENTS.map(([k, t]) => (
        <button
          key={k}
          type="button"
          className={`opt ${events.includes(k) ? "on" : ""}`}
          onClick={() => setEvents(events.includes(k) ? events.filter((x) => x !== k) : [...events, k])}
        >
          {t}
        </button>
      ))}
      <input aria-label="Labels" value={labels} placeholder="Labels" onChange={(e) => setLabels(e.target.value)} />
      <select aria-label="Replies" value={replies} onChange={(e) => setReplies(e.target.value as "ask" | "post")}>
        <option value="ask">A person approves each reply</option>
        <option value="post">Posts without asking</option>
      </select>
      <button
        type="button"
        className="btn g"
        onClick={() => {
          onSave({
            events,
            labels: labels
              .split(",")
              .map((x) => x.trim())
              .filter(Boolean),
            replies,
          });
          setOpen(false);
        }}
      >
        Save
      </button>
    </span>
  );
}

/** Who someone in the chat app is in Inferazo. People link themselves (the bot sends them a link); admins can too. */
function People({
  c,
  people,
  members,
  canEdit,
  onAdd,
  onRemove,
}: {
  c: Conn;
  people: Person[];
  members: { userId: string; email: string; name: string }[];
  canEdit: boolean;
  onAdd: (b: Record<string, unknown>) => void;
  onRemove: (id: string) => void;
}) {
  const [ext, setExt] = useState("");
  const [label, setLabel] = useState("");
  const [uid, setUid] = useState(members[0]?.userId ?? "");
  return (
    <>
      <h4>People</h4>
      <p className="note">
        {c.provider === "github"
          ? "GitHub accounts linked to members. Only they start the bot; everyone else is ignored. A GitHub account is linked by its number (api.github.com/users/<login> shows it as id)."
          : `${NAMES[c.provider]} accounts linked to members. Someone not linked who writes to the app gets a private link: they open it signed in to Inferazo and send the app the number it shows.`}
      </p>
      <table>
        <tbody>
          {people.map((x) => (
            <tr key={x.id}>
              <td>{x.externalLabel || x.externalUser}</td>
              <td>
                {x.name || x.email} <span className="note">{x.email}</span>
              </td>
              <td className="note">{x.source === "self" ? "linked themselves" : "linked by an admin"}</td>
              <td>
                <button type="button" className="btn g" onClick={() => onRemove(x.id)}>
                  Unlink
                </button>
              </td>
            </tr>
          ))}
          {!people.length && (
            <tr>
              <td className="note">Nobody linked yet.</td>
            </tr>
          )}
        </tbody>
      </table>
      {canEdit && (
        <div className="row" style={{ flexWrap: "wrap", gap: 8 }}>
          <input
            aria-label="Their id in the app"
            name="externalUser"
            value={ext}
            placeholder={
              c.provider === "github"
                ? "GitHub user number (583231)"
                : c.provider === "slack"
                  ? "U0123ABCD"
                  : "Entra object id"
            }
            onChange={(e) => setExt(e.target.value)}
          />
          <input
            aria-label="Their name in the app"
            name="externalLabel"
            value={label}
            placeholder={c.provider === "github" ? "@login" : "Name"}
            onChange={(e) => setLabel(e.target.value)}
          />
          <select aria-label="Member" value={uid} onChange={(e) => setUid(e.target.value)}>
            {members.map((m) => (
              <option key={m.userId} value={m.userId}>
                {m.name || m.email}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="btn g"
            onClick={() => {
              onAdd({ externalUser: ext, externalLabel: label, userId: uid });
              setExt("");
              setLabel("");
            }}
          >
            Link
          </button>
        </div>
      )}
    </>
  );
}
