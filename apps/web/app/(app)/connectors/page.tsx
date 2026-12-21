"use client";
import { useCallback, useEffect, useState } from "react";
import { api, fmtDate } from "@/lib/client";
import { AppsCatalog } from "./catalog";

export default function Connectors() {
  const [data, setData] = useState<any>(null);
  const [bots, setBots] = useState<any[]>([]);
  const [approvals, setApprovals] = useState<any[]>([]);
  const [err, setErr] = useState("");
  const [botName, setBotName] = useState("");
  const [newToken, setNewToken] = useState<{ name: string; token: string } | null>(null);
  const [origin, setOrigin] = useState("");

  const load = useCallback(async () => {
    setData(await api("/api/connectors"));
    setBots((await api("/api/gateway/bots")).bots);
    setApprovals((await api("/api/gateway/approvals")).approvals);
  }, []);
  useEffect(() => {
    setOrigin(window.location.origin);
    const e = new URLSearchParams(window.location.search).get("error");
    if (e) setErr(e);
    load().catch((x) => setErr(x.message));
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

  if (!data) return <p className="note">{err || "Loading…"}</p>;
  const saas = data.mode === "saas";

  return (
    <>
      <AppsCatalog />
      {err && <p className="err">{err}</p>}

      <div className="card">
        <h3>Waiting for a person ({approvals.length})</h3>
        <p className="note">
          Calls a bot made to a tool that needs approval. Approve runs it once, with exactly these arguments.
        </p>
        {approvals.length === 0 && <p className="note">Nothing waiting.</p>}
        {approvals.map((a) => (
          <div
            key={a.id}
            className="row"
            style={{ justifyContent: "space-between", borderTop: "1px solid var(--ln)", padding: "8px 0" }}
          >
            <div>
              <b>{a.who}</b> wants <b>{a.tool}</b> on {a.connector}
              <div className="note">
                {a.step ?? a.argsSummary} · {fmtDate(a.createdAt)}
              </div>
            </div>
            <div className="row">
              <button
                type="button"
                className="btn small"
                onClick={() =>
                  run(() => api(`/api/gateway/approvals/${a.id}`, { method: "POST", json: { decision: "approve" } }))
                }
              >
                Approve
              </button>
              <button
                type="button"
                className="btn g small"
                onClick={() =>
                  run(() => api(`/api/gateway/approvals/${a.id}`, { method: "POST", json: { decision: "reject" } }))
                }
              >
                Reject
              </button>
            </div>
          </div>
        ))}
      </div>

      <div className="card">
        <h3>Bots and scripts that use the gateway</h3>
        <p className="note">
          Each gets its own token and sees only the tools you grant it on each connector's page (read-only or read and
          write, per tool, with daily send limits and approvals). People use their own signed-in session instead.
        </p>
        <div className="copyf">
          <code>MCP endpoint: {origin}/api/mcp</code>
        </div>
        {newToken && (
          <div style={{ margin: "10px 0" }}>
            <p className="am">Copy the token for {newToken.name} now. It is shown once and stored only as a hash.</p>
            <div className="token">{newToken.token}</div>
          </div>
        )}
        <table>
          <tbody>
            {bots.map((b) => (
              <tr key={b.id}>
                <td>{b.name}</td>
                <td className="note">{b.tokenHint}</td>
                <td className="note">
                  {b.revokedAt ? `Revoked ${fmtDate(b.revokedAt)}` : `Created ${fmtDate(b.createdAt)}`}
                </td>
                <td>
                  {!b.revokedAt && (
                    <button
                      type="button"
                      className="btn g small"
                      onClick={() => run(() => api(`/api/gateway/bots/${b.id}`, { method: "DELETE" }))}
                    >
                      Revoke
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="row" style={{ marginTop: 10 }}>
          <input
            aria-label="Bot name"
            placeholder="Bot name, e.g. Research"
            value={botName}
            onChange={(e) => setBotName(e.target.value)}
            style={{ maxWidth: 280 }}
          />
          <button
            type="button"
            className="btn g"
            disabled={!botName.trim()}
            onClick={() =>
              run(async () => {
                const r = await api("/api/gateway/bots", { method: "POST", json: { name: botName } });
                setNewToken({ name: r.name, token: r.token });
                setBotName("");
              })
            }
          >
            Add a bot
          </button>
        </div>
      </div>

      <div className="card">
        <h3>Open-source MCP servers we vetted</h3>
        <p className="note">
          Other apps connect through their own open-source MCP server (OSI licence only), run on the office's server in
          a locked container (read-only system, no extra privileges, memory and process limits), with the office's own
          key.
        </p>
        {saas && <p className="am">{data.catalog[0]?.reason}</p>}
        <table>
          <thead>
            <tr>
              <th>App</th>
              <th>Server</th>
              <th>Licence</th>
              <th>Stars · last change</th>
              <th>Tested by us</th>
            </tr>
          </thead>
          <tbody>
            {data.catalog.map((e: any) => (
              <tr key={e.id}>
                <td>{e.name}</td>
                <td className="note">{e.repo}</td>
                <td>{e.licence}</td>
                <td className="note">
                  {e.stars.toLocaleString()} · {e.lastPush}
                </td>
                <td className="note">{e.tested}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
