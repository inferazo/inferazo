"use client";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { api, fmtDate } from "@/lib/client";
import { askConfirm } from "@/lib/in-page-dialog";
import { type ScopeRow, STATUS } from "../shared";

interface Tool {
  name: string;
  description: string;
  access: "read" | "write";
  cap?: string;
}

/** One principal's scope on this connector: read-only or read-and-write, per-tool allow, approval, caps. */
function ScopeEditor({
  title,
  note,
  principal,
  scope,
  tools,
  onSave,
  onRemove,
}: {
  title: string;
  note: string;
  principal: string;
  scope: ScopeRow | undefined;
  tools: Tool[];
  onSave: (s: ScopeRow) => Promise<void>;
  onRemove?: () => Promise<void>;
}) {
  const blank: ScopeRow = { principal, access: "read", tools: [], approvalTools: [], caps: {} };
  const [s, setS] = useState<ScopeRow>(scope ?? blank);
  const [saved, setSaved] = useState("");
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset only when the saved scope changes
  useEffect(() => {
    setS(scope ?? blank);
  }, [scope]);
  const toggle = (list: "tools" | "approvalTools", name: string, on: boolean) =>
    setS({ ...s, [list]: on ? [...s[list], name] : s[list].filter((t) => t !== name) });
  const caps = [...new Set(tools.map((t) => t.cap).filter(Boolean))] as string[];
  return (
    <div className="card">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <div>
          <h3>{title}</h3>
          <p className="note">{note}</p>
        </div>
        <div className="row">
          <label className="check">
            <input
              type="radio"
              name={`acc-${principal}`}
              checked={s.access === "read"}
              onChange={() => setS({ ...s, access: "read" })}
            />
            Read-only
          </label>
          <label className="check">
            <input
              type="radio"
              name={`acc-${principal}`}
              checked={s.access === "readwrite"}
              onChange={() => setS({ ...s, access: "readwrite" })}
            />
            Read and write
          </label>
        </div>
      </div>
      <table>
        <thead>
          <tr>
            <th>Tool</th>
            <th>Allowed</th>
            <th>Needs a person's approval</th>
          </tr>
        </thead>
        <tbody>
          {tools.map((t) => {
            const blocked = t.access === "write" && s.access === "read";
            return (
              <tr key={t.name}>
                <td>
                  <b>{t.name}</b> <span className={`pill ${t.access === "read" ? "ok" : "am"}`}>{t.access}</span>
                  <div className="note">{t.description}</div>
                </td>
                <td>
                  <label className="check">
                    <input
                      type="checkbox"
                      checked={s.tools.includes(t.name)}
                      onChange={(e) => toggle("tools", t.name, e.target.checked)}
                    />
                    {blocked && s.tools.includes(t.name) ? <span className="note">off while read-only</span> : ""}
                  </label>
                </td>
                <td>
                  {t.access === "write" && (
                    <label className="check">
                      <input
                        type="checkbox"
                        disabled={!s.tools.includes(t.name)}
                        checked={s.approvalTools.includes(t.name)}
                        onChange={(e) => toggle("approvalTools", t.name, e.target.checked)}
                      />
                    </label>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {caps.length > 0 && (
        <div className="row" style={{ marginTop: 10 }}>
          {caps.map((c) => (
            <label key={c} className="check">
              Daily limit for {c === "send" ? "emails sent" : c.replace(/_/g, " ")}
              <input
                type="number"
                min={0}
                max={10000}
                style={{ width: 90 }}
                value={s.caps[c] ?? (c === "send" ? 20 : 50)}
                onChange={(e) => setS({ ...s, caps: { ...s.caps, [c]: Number(e.target.value) } })}
              />
            </label>
          ))}
        </div>
      )}
      <div className="row" style={{ marginTop: 12 }}>
        <button
          type="button"
          className="btn small"
          onClick={async () => {
            await onSave(s);
            setSaved("Saved");
          }}
        >
          Save
        </button>
        {onRemove && (
          <button type="button" className="btn g small" onClick={onRemove}>
            Remove access
          </button>
        )}
        <span className="note">{saved}</span>
      </div>
    </div>
  );
}

export default function ConnectorPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const [d, setD] = useState<any>(null);
  const [err, setErr] = useState("");
  const [test, setTest] = useState<any>(null);
  const [addBot, setAddBot] = useState("");

  const load = useCallback(async () => setD(await api(`/api/connectors/${id}`)), [id]);
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    load()
      .then(async () => {
        if (q.get("test") || q.get("signedIn")) setTest(await api(`/api/connectors/${id}/test`, { method: "POST" }));
        await load();
      })
      .catch((e) => setErr(e.message));
  }, [id, load]);

  async function run(fn: () => Promise<unknown>) {
    setErr("");
    try {
      await fn();
    } catch (e) {
      setErr((e as Error).message);
    }
    await load().catch(() => {});
  }

  if (!d) return <p className="note">{err || "Loading…"}</p>;
  const c = d.connector;
  const [cls, word] = STATUS[c.status] ?? ["", c.status];
  const scopeOf = (p: string) => d.scopes.find((s: ScopeRow) => s.principal === p);
  const save = (p: string) => async (s: ScopeRow) =>
    run(() => api(`/api/connectors/${id}/scopes`, { method: "PUT", json: { ...s, principal: p } }));
  const botScopes = d.bots.filter((b: any) => scopeOf(`bot:${b.id}`));
  const mail = c.family === "mail";

  return (
    <>
      <div className="row" style={{ justifyContent: "space-between" }}>
        <div>
          <h1>{c.name}</h1>
          <p className="note">
            {c.label} · tools appear on the MCP endpoint as <code>{c.handle}__…</code>
            {c.catalog && ` · ${c.catalog.repo} (${c.catalog.licence})`}
          </p>
        </div>
        <Link className="btn g" href="/connectors">
          ← All connectors
        </Link>
      </div>
      {err && <p className="err">{err}</p>}
      <div className="card">
        <div className="row" style={{ justifyContent: "space-between" }}>
          <div>
            <span className={`pill ${cls}`}>{word}</span> <span className="note">updated {fmtDate(c.updatedAt)}</span>
            {c.lastError && <p className="rd">{c.lastError}</p>}
          </div>
          <div className="row">
            <button
              type="button"
              className="btn small"
              onClick={() => run(async () => setTest(await api(`/api/connectors/${id}/test`, { method: "POST" })))}
            >
              Test
            </button>
            {c.auth === "oauth" && (
              <button
                type="button"
                className="btn g small"
                onClick={() =>
                  run(async () => {
                    const r = await api(`/api/connectors/${id}/connect`, { method: "POST" });
                    window.location.href = r.authorizeUrl;
                  })
                }
              >
                Sign in again
              </button>
            )}
            <button
              type="button"
              className="btn g small"
              onClick={() =>
                run(() => api(`/api/connectors/${id}`, { method: "PATCH", json: { enabled: c.status === "off" } }))
              }
            >
              {c.status === "off" ? "Switch on" : "Switch off"}
            </button>
            <button
              type="button"
              className="btn g small"
              onClick={async () => {
                if (
                  !(await askConfirm({
                    title: `Remove ${c.name}?`,
                    message: "Its keys are deleted.",
                    confirmLabel: "Remove",
                    danger: true,
                  }))
                )
                  return;
                run(async () => {
                  await api(`/api/connectors/${id}`, { method: "DELETE" });
                  router.push("/connectors");
                });
              }}
            >
              Remove
            </button>
          </div>
        </div>
        {test && (
          <table style={{ marginTop: 10 }}>
            <tbody>
              {test.checks.map((x: any) => (
                <tr key={x.name}>
                  <td>{x.name}</td>
                  <td className="note">{x.detail}</td>
                  <td>
                    <span className={`pill ${x.ok ? "ok" : "rd"}`}>{x.ok ? "Pass" : "Fail"}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {mail && (
        <div className="card">
          <div className="row" style={{ justifyContent: "space-between" }}>
            <div>
              <h3>Sending email</h3>
              <p className="note">
                {c.config.allowSend
                  ? "On for this mailbox. Each person or bot still needs send_message granted below, with a daily limit; approvals make a person click Send."
                  : "Off. The server reads and saves drafts; a person sends every reply from their mail app."}
                {c.kind === "outlook_mail" &&
                  " Switching it on asks Microsoft for the Mail.Send permission at the next sign-in."}
              </p>
            </div>
            <button
              type="button"
              className="btn g small"
              onClick={() =>
                run(() => api(`/api/connectors/${id}`, { method: "PATCH", json: { allowSend: !c.config.allowSend } }))
              }
            >
              {c.config.allowSend ? "Switch sending off" : "Allow sending"}
            </button>
          </div>
          <div className="row" style={{ justifyContent: "space-between", marginTop: 10 }}>
            <div>
              <h3>Email triage</h3>
              <p className="note">
                {c.usedBy.includes("email_triage")
                  ? "This is the mailbox Email triage works on."
                  : "Not used by Email triage."}
              </p>
            </div>
            <button
              type="button"
              className="btn g small"
              onClick={() =>
                run(() =>
                  api(`/api/connectors/${id}`, {
                    method: "PATCH",
                    json: { usedBy: c.usedBy.includes("email_triage") ? [] : ["email_triage"] },
                  }),
                )
              }
            >
              {c.usedBy.includes("email_triage") ? "Stop using for triage" : "Use for Email triage"}
            </button>
          </div>
        </div>
      )}

      {c.writeSwitch && (
        <div className="card">
          <div className="row" style={{ justifyContent: "space-between" }}>
            <div>
              <h3>Allow changes</h3>
              <p className="note">
                {c.config.allowWrite
                  ? "On: tools that create, change or delete are offered; grant them per bot below. Sending, deleting and other risky changes still wait for a person."
                  : "Off: bots and people can only read from it."}
                {c.auth === "oauth" && " Sign in again after switching it, so the app grants (or drops) write access."}
              </p>
            </div>
            <button
              type="button"
              className="btn g small"
              onClick={() =>
                run(() => api(`/api/connectors/${id}`, { method: "PATCH", json: { allowWrite: !c.config.allowWrite } }))
              }
            >
              {c.config.allowWrite ? "Switch changes off" : "Allow changes"}
            </button>
          </div>
        </div>
      )}

      {d.spaces?.length > 0 && (
        <div className="card">
          <h3>Spaces that may use it</h3>
          <p className="note">
            {c.spaceIds?.length
              ? "Only bots and people working in the ticked spaces see this connector."
              : "Every space. Tick spaces to keep it to those only."}
          </p>
          <div className="row" style={{ flexWrap: "wrap", gap: 6 }}>
            {d.spaces.map((s: { id: string; name: string }) => {
              const on = (c.spaceIds ?? []).includes(s.id);
              return (
                <button
                  key={s.id}
                  type="button"
                  className={`opt ${on ? "on" : ""}`}
                  aria-pressed={on}
                  onClick={() =>
                    run(() =>
                      api(`/api/connectors/${id}`, {
                        method: "PATCH",
                        json: {
                          spaceIds: on
                            ? (c.spaceIds ?? []).filter((x: string) => x !== s.id)
                            : [...(c.spaceIds ?? []), s.id],
                        },
                      }),
                    )
                  }
                >
                  {s.name}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {c.family === "calendar" && !c.writeSwitch && (
        <div className="card">
          <div className="row" style={{ justifyContent: "space-between" }}>
            <div>
              <h3>Creating events</h3>
              <p className="note">
                {c.config.allowCreate
                  ? "On: create_event is offered; grant it per bot below. Sign in again so the provider grants write access."
                  : "Off: the server reads events and free/busy only."}
              </p>
            </div>
            <button
              type="button"
              className="btn g small"
              onClick={() =>
                run(() =>
                  api(`/api/connectors/${id}`, { method: "PATCH", json: { allowCreate: !c.config.allowCreate } }),
                )
              }
            >
              {c.config.allowCreate ? "Switch off" : "Allow creating events"}
            </button>
          </div>
        </div>
      )}

      <h2>Who can use it</h2>
      {d.toolsError && <p className="rd">Could not list its tools: {d.toolsError}</p>}
      <ScopeEditor
        title="Everyone in the workspace (their own session)"
        note="What people can do with it in Ask, Email triage and MCP clients signed in as themselves."
        principal="users"
        scope={scopeOf("users")}
        tools={d.tools}
        onSave={save("users")}
      />
      {botScopes.map((b: any) => (
        <ScopeEditor
          key={b.id}
          title={`Bot: ${b.name}`}
          note="Calls with this bot's token. Writes can wait for a person; sends count against the daily limit."
          principal={`bot:${b.id}`}
          scope={scopeOf(`bot:${b.id}`)}
          tools={d.tools}
          onSave={save(`bot:${b.id}`)}
          onRemove={() => run(() => api(`/api/connectors/${id}/scopes?principal=bot:${b.id}`, { method: "DELETE" }))}
        />
      ))}
      <div className="row">
        <select aria-label="Bot" value={addBot} onChange={(e) => setAddBot(e.target.value)} style={{ maxWidth: 260 }}>
          <option value="">Give a bot access…</option>
          {d.bots
            .filter((b: any) => !scopeOf(`bot:${b.id}`))
            .map((b: any) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
        </select>
        <button
          type="button"
          className="btn g"
          disabled={!addBot}
          onClick={() =>
            run(async () => {
              await api(`/api/connectors/${id}/scopes`, {
                method: "PUT",
                json: { principal: `bot:${addBot}`, access: "read", tools: [], approvalTools: [], caps: {} },
              });
              setAddBot("");
            })
          }
        >
          Add
        </button>
        <Link className="note" href="/connectors">
          Bots are created on the Connectors page.
        </Link>
      </div>
      <p className="note" style={{ marginTop: 16 }}>
        <Link href={`/activity?connector=${id}`}>See this connector's calls in the Activity log</Link>
      </p>
    </>
  );
}
