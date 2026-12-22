"use client";
import { useCallback, useEffect, useState } from "react";
import { api, plural } from "@/lib/client";
import { modelLabel, ZDR_PHRASE } from "@/lib/privacy";
import { BackupModels } from "./backups";

interface Source {
  id: string;
  kind: string;
  name: string;
  baseUrl: string;
  models: string[];
  defaultModel: string | null;
  enabled: boolean;
  allowedUses: string[];
  hasKey: boolean;
  /** A "local" source whose address is on the internet: the host text goes to. */
  leavesTo: string | null;
}

export default function ModelSources() {
  const [data, setData] = useState<any>(null);
  const [me, setMe] = useState<any>(null);
  const [err, setErr] = useState("");
  const [form, setForm] = useState({
    kind: "local",
    name: "",
    baseUrl: "",
    apiKey: "",
    models: [] as string[],
    defaultModel: "",
  });
  const [probe, setProbe] = useState("");
  const [saved, setSaved] = useState("");

  const load = useCallback(async () => {
    setData(await api("/api/settings/model-sources"));
    setMe(await api("/api/me"));
  }, []);
  useEffect(() => {
    load().catch((e) => setErr(e.message));
  }, [load]);

  async function run(fn: () => Promise<unknown>, done = "Saved") {
    setErr("");
    setSaved("");
    try {
      await fn();
      setSaved(done);
    } catch (e) {
      setErr((e as Error).message);
    }
    await load();
  }

  async function test() {
    setProbe("Checking…");
    try {
      const r = await api("/api/settings/model-sources/test", {
        method: "POST",
        json: {
          baseUrl: form.kind === "openrouter" ? "https://openrouter.ai/api/v1" : form.baseUrl,
          apiKey: form.apiKey || undefined,
        },
      });
      if (!r.ok) setProbe(r.error);
      else {
        setProbe(`Answered in ${r.ms} ms · ${plural(r.models.length, "model")}`);
        setForm((f) => ({ ...f, models: r.models, defaultModel: r.models[0] ?? "" }));
      }
    } catch (e) {
      setProbe((e as Error).message);
    }
  }

  if (!data || !me) return <p className="note">{err || "Loading…"}</p>;
  const saas = data.mode === "saas";

  return (
    <>
      <h1>Model sources</h1>
      <p className="note">
        Where answers come from. Admins only. Every model call is in the Activity log with its model, tokens and cost.
      </p>
      {err && <p className="err">{err}</p>}
      <p className="ok" aria-live="polite">
        {saved}
      </p>
      <div style={{ overflowX: "auto" }}>
        <table>
          <thead>
            <tr>
              <th>Source</th>
              <th>Where</th>
              <th>Models</th>
              <th>{saas ? "Where the text goes" : "Does text leave the office?"}</th>
            </tr>
          </thead>
          <tbody>
            {data.builtIn.map((b: any) => (
              <tr key={b.name}>
                <td>
                  {b.name}
                  {b.note && <div className="note">{b.note}</div>}
                </td>
                <td className="note">{b.baseUrl}</td>
                <td>{b.models.join(", ")}</td>
                <td className={b.kind === "local" && !b.leavesTo ? "ok" : "rd"}>
                  {b.kind !== "local" ? `To ${ZDR_PHRASE}` : b.leavesTo ? `Yes: to ${b.leavesTo}` : "No"}
                </td>
              </tr>
            ))}
            {data.sources.map((s: Source) => (
              <tr key={s.id}>
                <td>
                  {s.name} {!s.enabled && <span className="pill am">Off</span>}
                </td>
                <td className="note">{s.baseUrl}</td>
                <td>{s.defaultModel ?? "—"}</td>
                <td>
                  <span className={s.kind === "local" && !s.leavesTo ? "ok" : "rd"}>
                    {s.kind !== "local" ? `Yes: to ${ZDR_PHRASE}` : s.leavesTo ? `Yes: to ${s.leavesTo}` : "No"}
                  </span>
                  {s.kind === "openrouter" && (
                    <label className="row" style={{ margin: "6px 0 0", color: "var(--ink)" }}>
                      <input
                        type="checkbox"
                        style={{ width: 18, minHeight: 18 }}
                        checked={s.allowedUses.includes("ask")}
                        onChange={(e) =>
                          run(() =>
                            api(`/api/settings/model-sources/${s.id}`, {
                              method: "PATCH",
                              json: {
                                allowedUses: e.target.checked
                                  ? [...new Set([...s.allowedUses, "ask"])]
                                  : s.allowedUses.filter((u) => u !== "ask"),
                              },
                            }),
                          )
                        }
                      />
                      Allowed for Ask
                    </label>
                  )}
                  {s.kind === "openrouter" && (
                    <label className="row" style={{ margin: "6px 0 0", color: "var(--ink)" }}>
                      <input
                        type="checkbox"
                        style={{ width: 18, minHeight: 18 }}
                        checked={s.allowedUses.includes("email")}
                        onChange={(e) =>
                          run(() =>
                            api(`/api/settings/model-sources/${s.id}`, {
                              method: "PATCH",
                              json: {
                                allowedUses: e.target.checked
                                  ? [...new Set([...s.allowedUses, "email"])]
                                  : s.allowedUses.filter((u) => u !== "email"),
                              },
                            }),
                          )
                        }
                      />
                      Allowed for Email triage (email text goes to OpenRouter)
                    </label>
                  )}
                  {s.kind === "openrouter" && (
                    <label className="row" style={{ margin: "6px 0 0", color: "var(--ink)" }}>
                      <input
                        type="checkbox"
                        style={{ width: 18, minHeight: 18 }}
                        checked={s.allowedUses.includes("invoices")}
                        onChange={(e) =>
                          run(() =>
                            api(`/api/settings/model-sources/${s.id}`, {
                              method: "PATCH",
                              json: {
                                allowedUses: e.target.checked
                                  ? [...new Set([...s.allowedUses, "invoices"])]
                                  : s.allowedUses.filter((u) => u !== "invoices"),
                              },
                            }),
                          )
                        }
                      />
                      Allowed for Invoices (invoice text goes to OpenRouter)
                    </label>
                  )}
                  {s.kind === "openrouter" && (
                    <label className="row" style={{ margin: "6px 0 0", color: "var(--ink)" }}>
                      <input
                        type="checkbox"
                        style={{ width: 18, minHeight: 18 }}
                        checked={s.allowedUses.includes("approvals")}
                        onChange={(e) =>
                          run(() =>
                            api(`/api/settings/model-sources/${s.id}`, {
                              method: "PATCH",
                              json: {
                                allowedUses: e.target.checked
                                  ? [...new Set([...s.allowedUses, "approvals"])]
                                  : s.allowedUses.filter((u) => u !== "approvals"),
                              },
                            }),
                          )
                        }
                      />
                      Allowed for Approval reviews (a bot's planned action and the conversation go to OpenRouter)
                    </label>
                  )}
                  {s.kind === "openrouter" &&
                    (
                      [
                        ["code", "Code chat (pasted code goes to OpenRouter)"],
                        ["computers", "Computer use (screenshots of the agent computer go to OpenRouter)"],
                        ["bots", "Bots (a bot's conversation and tool results go to OpenRouter)"],
                      ] as const
                    ).map(([use, text]) => (
                      <label key={use} className="row" style={{ margin: "6px 0 0", color: "var(--ink)" }}>
                        <input
                          type="checkbox"
                          style={{ width: 18, minHeight: 18 }}
                          checked={s.allowedUses.includes(use)}
                          onChange={(e) =>
                            run(() =>
                              api(`/api/settings/model-sources/${s.id}`, {
                                method: "PATCH",
                                json: {
                                  allowedUses: e.target.checked
                                    ? [...new Set([...s.allowedUses, use])]
                                    : s.allowedUses.filter((u) => u !== use),
                                },
                              }),
                            )
                          }
                        />
                        Allowed for {text}
                      </label>
                    ))}
                  <div className="row" style={{ marginTop: 6 }}>
                    <button
                      type="button"
                      className="btn g"
                      style={{ minHeight: 30, padding: "2px 10px" }}
                      onClick={() =>
                        run(() =>
                          api(`/api/settings/model-sources/${s.id}`, {
                            method: "PATCH",
                            json: { enabled: !s.enabled },
                          }),
                        )
                      }
                    >
                      {s.enabled ? "Switch off" : "Switch on"}
                    </button>
                    <button
                      type="button"
                      className="btn g"
                      style={{ minHeight: 30, padding: "2px 10px" }}
                      onClick={() => run(() => api(`/api/settings/model-sources/${s.id}`, { method: "DELETE" }))}
                    >
                      Remove
                    </button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="card">
        <h3>
          <label htmlFor="ask-model" style={{ margin: 0, font: "inherit", color: "inherit" }}>
            Ask uses
          </label>
        </h3>
        {saas ? (
          <select
            id="ask-model"
            name="askModel"
            value={me.askModel ?? me.saasModels[0]}
            onChange={(e) =>
              run(() => api("/api/settings/tenant", { method: "PATCH", json: { askModel: e.target.value } }))
            }
          >
            {me.saasModels.map((m: string) => (
              <option key={m} value={m}>
                {modelLabel(m)} ({m})
              </option>
            ))}
          </select>
        ) : (
          <select
            id="ask-model"
            name="askSourceId"
            value={me.askSourceId ?? ""}
            onChange={(e) =>
              run(() => api("/api/settings/tenant", { method: "PATCH", json: { askSourceId: e.target.value || null } }))
            }
          >
            <option value="">This server's own model</option>
            {data.sources.map((s: Source) => (
              <option key={s.id} value={s.id}>
                {s.name} · {s.defaultModel}
              </option>
            ))}
          </select>
        )}
      </div>

      <div className="card">
        <h3>
          <label htmlFor="approval-model" style={{ margin: 0, font: "inherit", color: "inherit" }}>
            Approval reviews use
          </label>
        </h3>
        <p className="note">
          In Auto-review (Settings › Permissions) this model checks each risky action a bot wants to take. If it fails
          or is slow, a person decides.
        </p>
        {saas ? (
          <select
            id="approval-model"
            name="approvalModel"
            value={me.approvalModel ?? me.approvalModels[0]}
            onChange={(e) =>
              run(() => api("/api/settings/tenant", { method: "PATCH", json: { approvalModel: e.target.value } }))
            }
          >
            {me.approvalModels.map((m: string, i: number) => (
              <option key={m} value={m}>
                {modelLabel(m)} ({m}){i === 0 ? " · small, recommended" : ""}
              </option>
            ))}
          </select>
        ) : (
          <select
            id="approval-model"
            name="approvalSourceId"
            value={me.approvalSourceId ?? ""}
            onChange={(e) =>
              run(() =>
                api("/api/settings/tenant", { method: "PATCH", json: { approvalSourceId: e.target.value || null } }),
              )
            }
          >
            <option value="">This server's own model</option>
            {data.sources
              .filter((s: Source) => s.kind !== "openrouter" || s.allowedUses.includes("approvals"))
              .map((s: Source) => (
                <option key={s.id} value={s.id}>
                  {s.name} · {s.defaultModel}
                </option>
              ))}
          </select>
        )}
      </div>

      <BackupModels saas={saas} />

      {!saas && (
        <div className="card">
          <h3>Add a source</h3>
          <label htmlFor="kind">Type</label>
          <select id="kind" name="kind" value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value })}>
            <option value="local">Another computer on the office network (any OpenAI-compatible server)</option>
            <option value="openrouter">OpenRouter (the office's own key; zero-retention providers only)</option>
          </select>
          <label htmlFor="name">Name</label>
          <input
            id="name"
            name="name"
            value={form.name}
            onChange={(e) => setForm({ ...form, name: e.target.value })}
            placeholder="Back-office GPU box"
          />
          {form.kind === "local" && (
            <>
              <label htmlFor="url">Address</label>
              <input
                id="url"
                name="baseUrl"
                value={form.baseUrl}
                onChange={(e) => setForm({ ...form, baseUrl: e.target.value })}
                placeholder="http://192.168.10.52:8000/v1"
              />
            </>
          )}
          <label htmlFor="key">Key {form.kind === "local" ? "(if the server needs one)" : ""}</label>
          <input
            id="key"
            name="apiKey"
            type="password"
            value={form.apiKey}
            onChange={(e) => setForm({ ...form, apiKey: e.target.value })}
            autoComplete="off"
          />
          <div className="row" style={{ marginTop: 12 }}>
            <button type="button" className="btn g" onClick={test}>
              Test and list models
            </button>
            <span className="note">{probe}</span>
          </div>
          {form.models.length > 0 && (
            <>
              <label htmlFor="model">Model</label>
              <select
                id="model"
                name="model"
                value={form.defaultModel}
                onChange={(e) => setForm({ ...form, defaultModel: e.target.value })}
              >
                {form.models.map((m) => (
                  <option key={m}>{m}</option>
                ))}
              </select>
            </>
          )}
          {form.kind === "openrouter" && (
            <p className="note" style={{ marginTop: 10 }}>
              OpenRouter starts allowed for nothing. Allow it use by use above. Every request goes only to {ZDR_PHRASE}.
            </p>
          )}
          <button
            type="button"
            className="btn"
            style={{ marginTop: 12 }}
            disabled={!form.name || !form.defaultModel}
            onClick={() =>
              run(async () => {
                await api("/api/settings/model-sources", {
                  method: "POST",
                  json: { ...form, models: [form.defaultModel], apiKey: form.apiKey || undefined },
                });
                setForm({ kind: "local", name: "", baseUrl: "", apiKey: "", models: [], defaultModel: "" });
                setProbe("");
              }, "Source saved")
            }
          >
            Save source
          </button>
        </div>
      )}
    </>
  );
}
