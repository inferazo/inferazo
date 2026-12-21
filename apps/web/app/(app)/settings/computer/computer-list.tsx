"use client";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { api, fmtDate } from "@/lib/client";
import { askConfirm } from "@/lib/in-page-dialog";

interface Computer {
  id: string;
  name: string;
  status: string;
  botId: string | null;
  doing: string | null;
  lastError: string | null;
  network: string;
  connectorHandle: string | null;
  updatedAt: string;
}

const STATUS: Record<string, string> = { running: "ok", starting: "am", error: "rd", stopped: "" };

/**
 * The workspace's computers as gateway connectors (Settings → Bot's computer): start one by hand for a
 * bot that has it in its scope, watch it, take over, remove it. A bot drives it through deskctl's MCP tools behind
 * our MCP gateway; anything that sends, books, buys or submits waits for a person.
 */
export function ComputerList() {
  const [d, setD] = useState<any>(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState("");
  const [name, setName] = useState("");
  const [sel, setSel] = useState<string | null>(null);
  const [view, setView] = useState<{ url: string; interactive: boolean; runner: string } | null>(null);
  const [shot, setShot] = useState<{ text: string; image: string | null } | null>(null);

  const load = useCallback(async () => {
    const r = await api("/api/computers");
    setD(r);
    return r;
  }, []);
  useEffect(() => {
    load().catch((e) => setErr(e.message));
  }, [load]);

  async function act(key: string, fn: () => Promise<unknown>) {
    setErr("");
    setBusy(key);
    try {
      await fn();
      await load();
    } catch (e) {
      setErr((e as Error).message);
    }
    setBusy("");
  }

  async function open(id: string, interactive: boolean) {
    setSel(id);
    setShot(null);
    await act(`view-${id}`, async () => {
      const v = await api(`/api/computers/${id}/view`, { method: "POST", json: { interactive } });
      setView(v);
      if (v.runner === "fake") setShot(await api(`/api/computers/${id}/observe`, { method: "POST" }));
    });
  }

  if (!d) return <p className="note">{err || "Loading…"}</p>;

  if (!d.runsHere) return null;

  const list = d.computers as Computer[];
  const current = list.find((c) => c.id === sel) ?? null;
  return (
    <>
      <p className="note">
        Each computer is also a connector: a bot with it in its scope can use it from its own runs. Tasks above use the
        first one (made for you on first use).
      </p>
      {err && <p className="err">{err}</p>}
      <table>
        <thead>
          <tr>
            <th>Computer</th>
            <th>Agent</th>
            <th>Doing</th>
            <th>Network</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {list.length === 0 && (
            <tr>
              <td colSpan={5} className="note">
                No computers yet.
              </td>
            </tr>
          )}
          {list.map((c) => (
            <tr key={c.id}>
              <td>
                <b>{c.name}</b>
                <div className={`note ${STATUS[c.status] ?? ""}`}>{c.status}</div>
                {c.lastError && <div className="rd note">{c.lastError}</div>}
              </td>
              <td>{c.botId ? c.botId : <span className="note">—</span>}</td>
              <td>{c.doing ?? (c.status === "running" ? "Idle" : "Stopped")}</td>
              <td className="note">{c.network}</td>
              <td>
                <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                  {c.status === "running" ? (
                    <>
                      <button
                        type="button"
                        className="btn g small"
                        disabled={busy !== ""}
                        onClick={() => open(c.id, false)}
                      >
                        Watch
                      </button>
                      {d.admin && (
                        <button
                          type="button"
                          className="btn g small"
                          disabled={busy !== ""}
                          onClick={() =>
                            act(`stop-${c.id}`, () => api(`/api/computers/${c.id}/stop`, { method: "POST" }))
                          }
                        >
                          {busy === `stop-${c.id}` ? "Stopping…" : "Stop"}
                        </button>
                      )}
                    </>
                  ) : (
                    d.admin && (
                      <button
                        type="button"
                        className="btn small"
                        disabled={busy !== ""}
                        onClick={() =>
                          act(`start-${c.id}`, () => api(`/api/computers/${c.id}/start`, { method: "POST" }))
                        }
                      >
                        {busy === `start-${c.id}` ? "Starting…" : "Start"}
                      </button>
                    )
                  )}
                  {d.admin && c.status !== "running" && (
                    <button
                      type="button"
                      className="btn g small"
                      disabled={busy !== ""}
                      onClick={async () => {
                        if (
                          await askConfirm({
                            message: `Remove ${c.name}? Its desktop and gateway connector are deleted.`,
                            confirmLabel: "Remove",
                            danger: true,
                          })
                        )
                          act(`rm-${c.id}`, () => api(`/api/computers/${c.id}`, { method: "DELETE" }));
                      }}
                    >
                      Remove
                    </button>
                  )}
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      {current && view && (
        <div className="card" style={{ marginTop: 14 }}>
          <h3>
            {current.name} · {view.interactive ? "you have the mouse and keyboard" : "live view"}
          </h3>
          {view.runner === "fake" ? (
            <div className="screen">
              {shot?.image && (
                // biome-ignore lint/performance/noImgElement: a data: screenshot, not a static asset
                <img alt={`Screen of ${current.name}`} src={`data:image/png;base64,${shot.image}`} width={64} />
              )}
              <p>{shot?.text ?? "Loading the screen…"}</p>
            </div>
          ) : (
            <iframe className="screen" title={`Screen of ${current.name}`} src={view.url} />
          )}
          <div className="row" style={{ marginTop: 10, gap: 8 }}>
            {d.admin && !view.interactive && (
              <button type="button" className="btn" onClick={() => open(current.id, true)}>
                Take over
              </button>
            )}
            {view.interactive && (
              <button type="button" className="btn g" onClick={() => open(current.id, false)}>
                Hand back (view only)
              </button>
            )}
            <button
              type="button"
              className="btn g"
              onClick={() => {
                setView(null);
                setSel(null);
              }}
            >
              Close
            </button>
          </div>
          <p className="note" style={{ marginTop: 8 }}>
            The screen link works for 10 minutes and only for this workspace. Taking over is in the Activity log.
            Updated {fmtDate(current.updatedAt)}.
          </p>
        </div>
      )}

      {d.admin && (
        <div className="card" style={{ marginTop: 14 }}>
          <h3>New computer</h3>
          <form
            className="row"
            style={{ gap: 8 }}
            onSubmit={(e) => {
              e.preventDefault();
              act("new", async () => {
                await api("/api/computers", { method: "POST", json: { name } });
                setName("");
              });
            }}
          >
            <input
              id="computer-name"
              name="name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="desk-1"
              aria-label="Name"
            />
            <button type="submit" className="btn" disabled={busy !== "" || !name.trim()}>
              Add
            </button>
          </form>
          <p className="note" style={{ marginTop: 8 }}>
            Each computer also appears under <Link href="/connectors">Connectors</Link>, where you give a bot access to
            it: looking at the screen, clicking and typing, and actions that always wait for a person's approval. Each
            desktop needs about 1–2 GB of memory.
          </p>
        </div>
      )}
    </>
  );
}
