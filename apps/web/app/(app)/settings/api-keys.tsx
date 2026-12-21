"use client";
import { useCallback, useEffect, useState } from "react";
import { api, fmtDay } from "@/lib/client";

const SCOPE_WORDS: Record<string, string> = {
  chat: "Chat and Ask (models, with your documents if asked)",
  documents: "Documents (upload, list, delete)",
  bots: "Bots (list, run, read run results)",
  "activity:read": "Activity log (read)",
};

/** Settings → API keys: admins make scoped keys for the public API (docs at /api/docs). Shown once, stored hashed. */
export function ApiKeys() {
  const [d, setD] = useState<any>(null);
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<string[]>(["chat"]);
  const [rate, setRate] = useState(60);
  const [made, setMade] = useState<{ name: string; key: string } | null>(null);
  const [err, setErr] = useState("");
  const load = useCallback(async () => setD(await api("/api/settings/api-keys")), []);
  useEffect(() => {
    load().catch((e) => setErr(e.message));
  }, [load]);
  async function run(fn: () => Promise<unknown>) {
    setErr("");
    try {
      await fn();
    } catch (e) {
      setErr((e as Error).message);
    }
    await load().catch(() => {});
  }
  if (!d) return null;
  const live = d.keys.filter((k: any) => !k.revokedAt);
  return (
    <div className="card" id="api-keys">
      <h3>API keys</h3>
      <p className="note">
        For your own programs: an OpenAI-compatible chat endpoint, Ask with citations, documents, bots and the activity
        log. Reference: <a href="/api/docs">API docs</a>. A key acts as you, stops working if you stop being an admin,
        and its model use counts against this workspace's limits.
      </p>
      {err && <p className="err">{err}</p>}
      {made && (
        <div className="card">
          <strong>Copy the key for “{made.name}” now. It is not shown again.</strong>
          <pre style={{ whiteSpace: "pre-wrap", wordBreak: "break-all" }}>{made.key}</pre>
          <button type="button" className="btn g small" onClick={() => setMade(null)}>
            I copied it
          </button>
        </div>
      )}
      <table>
        <thead>
          <tr>
            <th>Name</th>
            <th>Key</th>
            <th>Can use</th>
            <th>Per minute</th>
            <th>Last used</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {live.length === 0 && (
            <tr>
              <td colSpan={6} className="note">
                No keys yet.
              </td>
            </tr>
          )}
          {live.map((k: any) => (
            <tr key={k.id}>
              <td>{k.name}</td>
              <td>
                <code>{k.tokenHint}</code>
              </td>
              <td className="note">{k.scopes.join(", ")}</td>
              <td>{k.ratePerMinute}</td>
              <td className="note">{k.lastUsedAt ? fmtDay(k.lastUsedAt) : "Never"}</td>
              <td>
                <button
                  type="button"
                  className="btn g small"
                  onClick={() => run(() => api(`/api/settings/api-keys/${k.id}`, { method: "DELETE" }))}
                >
                  Revoke
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <label htmlFor="ak-name">New key name</label>
      <input id="ak-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Intranet search" />
      <fieldset style={{ border: 0, padding: 0 }}>
        <legend className="note">What it may use</legend>
        {(d.scopes as string[]).map((s) => (
          <label key={s} style={{ display: "block", fontWeight: 400 }}>
            <input
              type="checkbox"
              checked={scopes.includes(s)}
              onChange={(e) => setScopes(e.target.checked ? [...scopes, s] : scopes.filter((x) => x !== s))}
            />{" "}
            {SCOPE_WORDS[s] ?? s}
          </label>
        ))}
      </fieldset>
      <label htmlFor="ak-rate">Requests a minute</label>
      <input
        id="ak-rate"
        type="number"
        min={1}
        max={600}
        value={rate}
        onChange={(e) => setRate(Number(e.target.value))}
      />
      <div className="row" style={{ marginTop: 8 }}>
        <button
          type="button"
          className="btn"
          disabled={!name.trim() || scopes.length === 0}
          onClick={() =>
            run(async () => {
              const r = await api("/api/settings/api-keys", {
                method: "POST",
                json: { name, scopes, ratePerMinute: rate },
              });
              setMade({ name: r.name, key: r.key });
              setName("");
            })
          }
        >
          Make key
        </button>
      </div>
    </div>
  );
}
