"use client";
import { useCallback, useEffect, useState } from "react";
import { api, fmtDay } from "@/lib/client";
import { askConfirm, showToast } from "@/lib/in-page-dialog";

/**
 * Inferazo Cloud: self-hosted servers linked to this workspace for cloud desktops (docs/cloud-desktops.md). Make a
 * pair code, unlink a server, and the kill switch that stops every cloud desktop at once.
 */
type Overview =
  | { available: false }
  | {
      available: true;
      included: boolean;
      off: boolean;
      links: { id: string; name: string; createdAt: string; lastSeenAt: string | null; running: number }[];
    };

export function LinkedServers({ canManage }: { canManage: boolean }) {
  const [o, setO] = useState<Overview | null>(null);
  const [code, setCode] = useState<{ code: string; expiresAt: string } | null>(null);
  const [err, setErr] = useState("");
  const load = useCallback(() => {
    api<Overview>("/api/billing/cloud-desks")
      .then(setO)
      .catch(() => setO({ available: false }));
  }, []);
  useEffect(() => {
    load();
  }, [load]);
  if (!o || !o.available) return null;

  async function act(f: () => Promise<unknown>, ok: string) {
    setErr("");
    try {
      await f();
      showToast(ok);
      load();
    } catch (e) {
      setErr((e as Error).message);
    }
  }

  return (
    <div className="card">
      <h3>Linked servers (cloud desktops)</h3>
      <p className="note">
        Run Inferazo on your own server and rent its bots' desktops here. Their computer-hours come out of this
        workspace's allowance. The pages those bots open and their screens pass through our cloud; chats, files and
        models stay on your server.
      </p>
      {!o.included && <p className="note warn">Add Cloud desktops, or choose any paid plan above, to link a server.</p>}
      {o.off && (
        <p className="err">Every cloud desktop is stopped for this workspace. Linked servers cannot start new ones.</p>
      )}
      {o.links.length ? (
        <table>
          <thead>
            <tr>
              <th>Server</th>
              <th>Linked</th>
              <th>Last seen</th>
              <th>Running</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {o.links.map((l) => (
              <tr key={l.id}>
                <td>{l.name}</td>
                <td>{fmtDay(l.createdAt)}</td>
                <td>{l.lastSeenAt ? fmtDay(l.lastSeenAt) : "never"}</td>
                <td>{l.running}</td>
                <td>
                  {canManage && (
                    <button
                      type="button"
                      className="btn g"
                      onClick={async () => {
                        if (
                          await askConfirm({
                            title: `Unlink ${l.name}?`,
                            message:
                              "Its cloud desktops stop now, their files and sign-ins are deleted, and the server can no longer start any.",
                            confirmLabel: "Unlink",
                            danger: true,
                          })
                        )
                          act(
                            () =>
                              api(`/api/billing/cloud-desks?link=${encodeURIComponent(l.id)}`, { method: "DELETE" }),
                            "Unlinked",
                          );
                      }}
                    >
                      Unlink
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="note">No server is linked.</p>
      )}
      {canManage && (
        <p style={{ marginTop: 10 }}>
          <button
            type="button"
            className="btn"
            disabled={!o.included || o.off}
            onClick={async () => {
              setErr("");
              try {
                setCode(await api("/api/billing/cloud-desks", { method: "POST", json: { action: "code" } }));
              } catch (e) {
                setErr((e as Error).message);
              }
            }}
          >
            Make a pair code
          </button>{" "}
          {o.off ? (
            <button
              type="button"
              className="btn g"
              onClick={() =>
                act(
                  () => api("/api/billing/cloud-desks", { method: "POST", json: { action: "resume" } }),
                  "Cloud desktops allowed again",
                )
              }
            >
              Allow cloud desktops again
            </button>
          ) : (
            <button
              type="button"
              className="btn g"
              onClick={async () => {
                if (
                  await askConfirm({
                    title: "Stop every cloud desktop?",
                    message:
                      "Running tasks on linked servers stop now, and no new cloud desktop starts until you allow them again.",
                    confirmLabel: "Stop all",
                    danger: true,
                  })
                )
                  act(
                    () => api("/api/billing/cloud-desks", { method: "POST", json: { action: "stop_all" } }),
                    "Every cloud desktop stopped",
                  );
              }}
            >
              Stop all cloud desktops
            </button>
          )}
        </p>
      )}
      {code && (
        <p>
          Pair code: <b style={{ fontSize: 20, letterSpacing: 2 }}>{code.code}</b>{" "}
          <span className="note">
            Type it on your server in Settings → Bot's computer → Desktops within 10 minutes. It works once.
          </span>
        </p>
      )}
      {err && <p className="err">{err}</p>}
    </div>
  );
}
