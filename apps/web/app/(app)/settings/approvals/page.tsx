"use client";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { api } from "@/lib/client";
import { NetworkSettings } from "./network";

/**
 * Settings › Permissions (also at /settings/approvals): how bots' risky actions are approved, in apps and on their
 * computers (Ask every time / Auto-review / Never ask), and the exceptions, two short lists of rules ("Ask first",
 * "Never ask"), each one sentence with Edit and Delete. A rule is plain words (matched in code when its words are all in
 * the step, else read by the approval model), a step on the bot's computer (site + action words), or an app action
 * with optional conditions (checked in code first, so it always wins). Workspace-wide; a bot or an app may have its
 * own mode (set on the bot, or on the Apps page).
 */
interface Rule {
  id: string;
  kind: "ask" | "never";
  botId: string | null;
  text: string | null;
  tool: string | null;
  conditions: {
    recipientDomain?: { in?: string[]; notIn?: string[] };
    amountOver?: number;
    site?: string;
    channel?: string;
    action?: string;
  };
  status: "active" | "suggested";
  evidence: number | null;
  sentence: string;
}
interface View {
  mode: "ask" | "auto" | "never";
  appMode: "saas" | "onprem";
  modes: { id: string; name: string; says: string; available: boolean }[];
  rules: Rule[];
  bots: { id: string; name: string; approvalMode: string | null }[];
  tools: { name: string; connector: string; effect: string; description: string }[];
}
interface Form {
  id: string | null;
  kind: "ask" | "never";
  how: "words" | "computer" | "action";
  text: string;
  tool: string;
  botId: string;
  recipients: "" | "outside" | "inside";
  domains: string;
  channel: string;
  site: string;
  amountOver: string;
  action: string;
}

const blank = (kind: "ask" | "never"): Form => ({
  id: null,
  kind,
  how: "words",
  text: "",
  tool: "",
  botId: "",
  recipients: "",
  domains: "",
  channel: "",
  site: "",
  amountOver: "",
  action: "",
});

const EFFECT_CHOICES: [string, string][] = [
  ["effect:send", "Any app: sending or posting"],
  ["effect:submit", "Any app: submitting forms"],
  ["effect:delete", "Any app: deleting"],
  ["effect:write", "Any app: changing things"],
];

function toForm(r: Rule): Form {
  const c = r.conditions ?? {};
  return {
    id: r.id,
    kind: r.kind,
    how: r.tool === "computer" ? "computer" : r.tool ? "action" : "words",
    text: r.text ?? "",
    tool: r.tool ?? "",
    botId: r.botId ?? "",
    recipients: c.recipientDomain?.notIn ? "outside" : c.recipientDomain?.in ? "inside" : "",
    domains: (c.recipientDomain?.notIn ?? c.recipientDomain?.in ?? []).join(", "),
    channel: c.channel ?? "",
    site: c.site ?? "",
    amountOver: c.amountOver === undefined ? "" : String(c.amountOver),
    action: c.action ?? "",
  };
}

function toBody(f: Form) {
  if (f.how === "words") return { kind: f.kind, text: f.text, tool: null, botId: f.botId || null };
  if (f.how === "computer")
    return {
      kind: f.kind,
      text: null,
      tool: "computer",
      conditions: { site: f.site, action: f.action },
      botId: f.botId || null,
    };
  const conditions: Record<string, unknown> = {};
  if (f.recipients && f.domains.trim())
    conditions.recipientDomain = f.recipients === "outside" ? { notIn: f.domains } : { in: f.domains };
  if (f.channel.trim()) conditions.channel = f.channel;
  if (f.site.trim()) conditions.site = f.site;
  if (f.amountOver.trim()) conditions.amountOver = f.amountOver;
  return { kind: f.kind, text: null, tool: f.tool, conditions, botId: f.botId || null };
}

export default function ApprovalSettings() {
  const [v, setV] = useState<View | null>(null);
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");
  const [form, setForm] = useState<Form | null>(null);
  const load = useCallback(async () => setV(await api("/api/settings/approvals")), []);
  useEffect(() => {
    load().catch((e) => setErr(e.message));
  }, [load]);

  async function run(fn: () => Promise<unknown>, done = "Saved") {
    setErr("");
    setMsg("");
    try {
      await fn();
      setMsg(done);
      await load();
      return true;
    } catch (e) {
      setErr((e as Error).message);
      return false;
    }
  }

  if (!v) return <p className="note">{err || "Loading…"}</p>;
  const botName = (id: string | null) => (id ? (v.bots.find((b) => b.id === id)?.name ?? "a bot") : null);
  const active = v.rules.filter((r) => r.status === "active");
  const suggested = v.rules.filter((r) => r.status === "suggested");
  const apps = [...new Set(v.tools.filter((t) => t.effect !== "read").map((t) => t.connector))];
  const overrides = v.bots.filter((b) => b.approvalMode);

  const ruleList = (kind: "ask" | "never") => (
    <div className="card">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <h3 style={{ margin: 0 }}>{kind === "ask" ? "Ask first" : "Never ask"}</h3>
        <button type="button" className="btn g" onClick={() => setForm(blank(kind))}>
          + Add rule
        </button>
      </div>
      <p className="note">
        {kind === "ask"
          ? "These always wait for a person, in every mode, in apps and on the bot's computer."
          : "These go ahead without asking, in Auto-review and Never ask. The always-ask list above still applies."}
      </p>
      {active.filter((r) => r.kind === kind).length === 0 && <p className="note">No rules yet.</p>}
      {active
        .filter((r) => r.kind === kind)
        .map((r) => (
          <div key={r.id} className="row approval-rule" style={{ justifyContent: "space-between", padding: "6px 0" }}>
            <span>
              {r.sentence}
              {botName(r.botId) && <span className="note"> · only {botName(r.botId)}</span>}
              {!r.tool && <span className="note"> · plain words (the approval model reads them when unsure)</span>}
            </span>
            <span className="row">
              <button type="button" className="btn g" onClick={() => setForm(toForm(r))}>
                Edit
              </button>
              <button
                type="button"
                className="btn g"
                onClick={() =>
                  run(() => api(`/api/settings/approvals/rules/${r.id}`, { method: "DELETE" }), "Rule deleted")
                }
              >
                Delete
              </button>
            </span>
          </div>
        ))}
    </div>
  );

  return (
    <>
      <h1>Permissions</h1>
      <p className="note">
        Bots ask before they send, submit, buy or delete, in apps and on their own computers. Choose who decides, and
        the exceptions. <Link href="/approvals">Open the approvals queue</Link>
      </p>
      {err && <p className="err">{err}</p>}
      {msg && <p className="note">{msg}.</p>}

      <div className="card">
        <label htmlFor="review-mode">
          <h3 style={{ margin: 0 }}>Review mode</h3>
        </label>
        <select
          id="review-mode"
          name="mode"
          value={v.mode}
          onChange={(e) =>
            run(() => api("/api/settings/approvals", { method: "PATCH", json: { mode: e.target.value } }))
          }
        >
          {v.modes.map((m) => (
            <option key={m.id} value={m.id} disabled={!m.available}>
              {m.name} — {m.says}
              {!m.available ? " (not on app.inferazo.com)" : ""}
            </option>
          ))}
        </select>
        <p className="note" data-testid="review-mode-says">
          {v.modes.find((m) => m.id === v.mode)?.name} — {v.modes.find((m) => m.id === v.mode)?.says}
        </p>
        <p className="note">
          Always asks, whatever you choose: payments and purchases, typing card or bank numbers, passwords and security
          settings, deleting or closing accounts, and new routines.
        </p>
        {v.mode === "auto" && (
          <p className="note">
            The approval model is set in <Link href="/settings/models">Model sources</Link>. Its one-line reason shows
            on each step and in the activity log. If it fails or is slow, a person decides.
          </p>
        )}
        {overrides.length > 0 && (
          <p className="note">
            Bots with their own setting:{" "}
            {overrides
              .map((b) => `${b.name} (${v.modes.find((m) => m.id === b.approvalMode)?.name ?? b.approvalMode})`)
              .join(", ")}
            . Change it on the bot.
          </p>
        )}
      </div>

      {suggested.length > 0 && (
        <div className="card">
          <h3>Suggested by bots</h3>
          <p className="note">People approved these several times. Accept to stop asking; only admins can.</p>
          {suggested.map((r) => (
            <div key={r.id} className="row" style={{ justifyContent: "space-between", padding: "6px 0" }}>
              <span>
                Always allow: {r.sentence}
                {botName(r.botId) && <span className="note"> · {botName(r.botId)}</span>}
                {r.evidence ? <span className="note"> · approved {r.evidence} times</span> : null}
              </span>
              <span className="row">
                <button
                  type="button"
                  className="btn"
                  onClick={() =>
                    run(
                      () =>
                        api(`/api/settings/approvals/rules/${r.id}`, { method: "PATCH", json: { status: "active" } }),
                      "Rule added",
                    )
                  }
                >
                  Accept
                </button>
                <button
                  type="button"
                  className="btn g"
                  onClick={() =>
                    run(
                      () =>
                        api(`/api/settings/approvals/rules/${r.id}`, {
                          method: "PATCH",
                          json: { status: "dismissed" },
                        }),
                      "Dismissed",
                    )
                  }
                >
                  Dismiss
                </button>
              </span>
            </div>
          ))}
        </div>
      )}

      <h2>Exceptions</h2>
      {ruleList("ask")}
      {ruleList("never")}

      {form && (
        <div className="card">
          <h3>
            {form.id ? "Edit rule" : "Add rule"}: {form.kind === "ask" ? "Ask first" : "Never ask"}
          </h3>
          <div className="row">
            <button
              type="button"
              className={`opt ${form.how === "words" ? "on" : ""}`}
              onClick={() => setForm({ ...form, how: "words" })}
            >
              In plain words
            </button>
            <button
              type="button"
              className={`opt ${form.how === "computer" ? "on" : ""}`}
              onClick={() => setForm({ ...form, how: "computer" })}
            >
              On the bot's computer
            </button>
            <button
              type="button"
              className={`opt ${form.how === "action" ? "on" : ""}`}
              onClick={() => setForm({ ...form, how: "action" })}
            >
              Pick an app action
            </button>
          </div>
          {form.how === "words" ? (
            <>
              <label htmlFor="rule-text">Rule</label>
              <input
                id="rule-text"
                name="text"
                value={form.text}
                maxLength={300}
                placeholder={
                  form.kind === "ask"
                    ? "Ask before emailing anyone outside our company"
                    : "Never ask for posting daily summaries in #general"
                }
                onChange={(e) => setForm({ ...form, text: e.target.value })}
              />
              <p className="note">
                Name the site or app (x.com, Gmail, dashboard.tawk.to) to limit where it applies. A step whose
                description holds all the rule's words matches at once; otherwise the approval model reads the rule in
                Auto-review. App-action rules are exact.
              </p>
            </>
          ) : form.how === "computer" ? (
            <>
              <div className="row">
                <span style={{ flex: 1 }}>
                  <label htmlFor="rule-computer-action">Action</label>
                  <input
                    id="rule-computer-action"
                    name="action"
                    value={form.action}
                    maxLength={120}
                    placeholder="Post replies"
                    onChange={(e) => setForm({ ...form, action: e.target.value })}
                  />
                </span>
                <span style={{ flex: 1 }}>
                  <label htmlFor="rule-computer-site">On the site</label>
                  <input
                    id="rule-computer-site"
                    name="site"
                    value={form.site}
                    placeholder="x.com"
                    onChange={(e) => setForm({ ...form, site: e.target.value })}
                  />
                </span>
              </div>
              <p className="note">
                Matches a step on that site (and its subdomains) whose description holds every word of the action, e.g.
                'Press "Reply" on x.com'. Leave the action empty for any step on the site.
              </p>
            </>
          ) : (
            <>
              <label htmlFor="rule-tool">Action</label>
              <select
                id="rule-tool"
                name="tool"
                value={form.tool}
                onChange={(e) => setForm({ ...form, tool: e.target.value })}
              >
                <option value="">Choose…</option>
                <optgroup label="Any app">
                  {EFFECT_CHOICES.map(([id, label]) => (
                    <option key={id} value={id}>
                      {label}
                    </option>
                  ))}
                </optgroup>
                {apps.map((app) => (
                  <optgroup key={app} label={app}>
                    <option value={`${app}.*`}>Anything in {app}</option>
                    {v.tools
                      .filter((t) => t.connector === app && t.effect !== "read")
                      .map((t) => (
                        <option key={t.name} value={t.name}>
                          {t.name.slice(app.length + 1).replace(/[_-]+/g, " ")} ({t.effect})
                        </option>
                      ))}
                  </optgroup>
                ))}
              </select>
              <label htmlFor="rule-recipients">Recipients (optional)</label>
              <div className="row">
                <select
                  id="rule-recipients"
                  name="recipients"
                  value={form.recipients}
                  onChange={(e) => setForm({ ...form, recipients: e.target.value as Form["recipients"] })}
                >
                  <option value="">Anyone</option>
                  <option value="outside">Anyone outside</option>
                  <option value="inside">Only people at</option>
                </select>
                {form.recipients && (
                  <input
                    aria-label="Domains"
                    name="domains"
                    value={form.domains}
                    placeholder="ourcompany.com"
                    onChange={(e) => setForm({ ...form, domains: e.target.value })}
                  />
                )}
              </div>
              <div className="row">
                <span style={{ flex: 1 }}>
                  <label htmlFor="rule-channel">Channel (optional)</label>
                  <input
                    id="rule-channel"
                    name="channel"
                    value={form.channel}
                    placeholder="#general"
                    onChange={(e) => setForm({ ...form, channel: e.target.value })}
                  />
                </span>
                <span style={{ flex: 1 }}>
                  <label htmlFor="rule-site">Site (optional)</label>
                  <input
                    id="rule-site"
                    name="site"
                    value={form.site}
                    placeholder="forms.example.com"
                    onChange={(e) => setForm({ ...form, site: e.target.value })}
                  />
                </span>
                <span style={{ flex: 1 }}>
                  <label htmlFor="rule-amount">Amount over (optional)</label>
                  <input
                    id="rule-amount"
                    name="amountOver"
                    inputMode="decimal"
                    value={form.amountOver}
                    onChange={(e) => setForm({ ...form, amountOver: e.target.value })}
                  />
                </span>
              </div>
            </>
          )}
          <label htmlFor="rule-bot">For</label>
          <select
            id="rule-bot"
            name="botId"
            value={form.botId}
            onChange={(e) => setForm({ ...form, botId: e.target.value })}
          >
            <option value="">Every bot</option>
            {v.bots.map((b) => (
              <option key={b.id} value={b.id}>
                Only {b.name}
              </option>
            ))}
          </select>
          <div className="row" style={{ marginTop: 12 }}>
            <button
              type="button"
              className="btn"
              onClick={async () => {
                const ok = await run(
                  () =>
                    form.id
                      ? api(`/api/settings/approvals/rules/${form.id}`, { method: "PATCH", json: toBody(form) })
                      : api("/api/settings/approvals/rules", { method: "POST", json: toBody(form) }),
                  form.id ? "Rule saved" : "Rule added",
                );
                if (ok) setForm(null);
              }}
            >
              Save rule
            </button>
            <button type="button" className="btn g" onClick={() => setForm(null)}>
              Cancel
            </button>
          </div>
        </div>
      )}

      <div className="card row" style={{ justifyContent: "space-between" }}>
        <div>
          <h3>App permissions</h3>
          <p className="note">
            Follows the approval settings you choose for each app's tools: which tools each bot may use at all, and
            whether an app has its own review mode, are set per app and per bot.
          </p>
        </div>
        <span className="row">
          <Link className="btn g" href="/ask/bots/manage">
            Open bots
          </Link>
          <Link className="btn g" href="/connectors">
            Open apps
          </Link>
        </span>
      </div>

      <NetworkSettings />
    </>
  );
}
