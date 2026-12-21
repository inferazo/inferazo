"use client";
import { useCallback, useEffect, useState } from "react";
import { api, fmtDate } from "@/lib/client";
import { askConfirm } from "@/lib/in-page-dialog";

interface Spec {
  kind: string;
  name: string;
  hosts: string[];
  givesContent: boolean;
  docs: string;
}
interface Row {
  kind: string;
  name: string;
  enabled: boolean;
  position: number;
  acknowledged: boolean;
  lastTestAt: string | null;
  lastTestOk: boolean | null;
  lastTestError: string | null;
}

/**
 * Settings → Web search → Search services: hosted search APIs tried in order before our own SearXNG (which stays the
 * free fallback). Keys are stored encrypted and never shown again.
 */
export function SearchServices() {
  const [mode, setMode] = useState<"saas" | "onprem">("saas");
  const [catalog, setCatalog] = useState<Spec[]>([]);
  const [rows, setRows] = useState<Row[]>([]);
  const [adding, setAdding] = useState("");
  const [key, setKey] = useState("");
  const [ack, setAck] = useState(false);
  const [msg, setMsg] = useState("");
  const [err, setErr] = useState("");
  const load = useCallback(async () => {
    const r = await api("/api/settings/search-providers");
    setMode(r.mode);
    setCatalog(r.catalog);
    setRows(r.providers);
  }, []);
  useEffect(() => {
    load().catch((e) => setErr(e.message));
  }, [load]);
  async function run(f: () => Promise<unknown>, ok?: string) {
    setErr("");
    setMsg("");
    try {
      await f();
      await load();
      if (ok) setMsg(ok);
    } catch (e) {
      setErr((e as Error).message);
    }
  }
  const onprem = mode === "onprem";
  const free = catalog.filter((c) => !rows.some((r) => r.kind === c.kind));
  const spec = (k: string) => catalog.find((c) => c.kind === k);
  const move = (i: number, d: number) => {
    const order = rows.map((r) => r.kind);
    const [x] = order.splice(i, 1);
    order.splice(i + d, 0, x as string);
    run(() => api("/api/settings/search-providers", { method: "PATCH", json: { order } }));
  };
  return (
    <div style={{ marginTop: 14 }}>
      <h4>Search services</h4>
      <p className="note">
        Hosted search APIs, tried in this order; the first that answers is used, and our own search service is the
        fallback. Only the search query is sent to them, never your documents.
        {onprem && " On this server each one stays off until you confirm that queries go to that company."}
      </p>
      {rows.length > 0 && (
        <ul className="memlist">
          {rows.map((r, i) => (
            <li key={r.kind}>
              <strong>
                {i + 1}. {r.name}
              </strong>{" "}
              <span className="note">
                {spec(r.kind)?.hosts.join(", ")}
                {spec(r.kind)?.givesContent ? " · returns page text" : ""}
                {r.lastTestAt
                  ? ` · test ${r.lastTestOk ? "passed" : `failed (${r.lastTestError ?? "error"})`} ${fmtDate(r.lastTestAt)}`
                  : ""}
              </span>
              <div className="row" style={{ gap: 8, marginTop: 4 }}>
                <label className="row" style={{ margin: 0 }}>
                  <input
                    type="checkbox"
                    style={{ width: 18, minHeight: 18 }}
                    checked={r.enabled}
                    onChange={async (e) => {
                      const on = e.target.checked;
                      if (on && onprem && !r.acknowledged) {
                        if (
                          !(await askConfirm({
                            title: `Switch ${r.name} on?`,
                            message: `Search queries typed in Ask will be sent to ${r.name} (${spec(r.kind)?.hosts.join(", ")}). Documents are never sent.`,
                            confirmLabel: "Switch it on",
                          }))
                        )
                          return;
                        run(() =>
                          api("/api/settings/search-providers", {
                            method: "PUT",
                            json: { kind: r.kind, enabled: true, acknowledged: true },
                          }),
                        );
                        return;
                      }
                      run(() =>
                        api("/api/settings/search-providers", { method: "PUT", json: { kind: r.kind, enabled: on } }),
                      );
                    }}
                  />
                  {r.enabled ? "On" : "Off"}
                </label>
                <button
                  type="button"
                  className="btn g"
                  onClick={() =>
                    run(async () => {
                      const t = await api(`/api/settings/search-providers/${r.kind}/test`, { method: "POST" });
                      if (!t.ok) throw new Error(`${r.name}: ${t.error}`);
                    }, `${r.name} answered.`)
                  }
                >
                  Test
                </button>
                <button type="button" className="linkb" disabled={i === 0} onClick={() => move(i, -1)}>
                  Up
                </button>
                <button type="button" className="linkb" disabled={i === rows.length - 1} onClick={() => move(i, 1)}>
                  Down
                </button>
                <button
                  type="button"
                  className="linkb"
                  onClick={async () => {
                    if (
                      await askConfirm({
                        title: `Remove ${r.name}?`,
                        message: "Its key is deleted too.",
                        confirmLabel: "Remove",
                        danger: true,
                      })
                    )
                      run(() => api(`/api/settings/search-providers/${r.kind}`, { method: "DELETE" }));
                  }}
                >
                  Remove
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {free.length > 0 && (
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            const k = adding;
            run(async () => {
              await api("/api/settings/search-providers", {
                method: "PUT",
                json: { kind: k, key, enabled: !onprem || ack, ...(onprem ? { acknowledged: ack } : {}) },
              });
              setKey("");
              setAck(false);
              setAdding("");
            }, "Added. Use Test to check the key.");
          }}
        >
          <select aria-label="Search service" value={adding} onChange={(e) => setAdding(e.target.value)}>
            <option value="">Add a search service…</option>
            {free.map((c) => (
              <option key={c.kind} value={c.kind}>
                {c.name}
              </option>
            ))}
          </select>
          {adding && (
            <>
              <input
                type="password"
                aria-label="API key"
                placeholder="API key"
                value={key}
                onChange={(e) => setKey(e.target.value)}
                autoComplete="off"
                style={{ flex: 1 }}
              />
              {onprem && (
                <label className="note row" style={{ margin: 0 }}>
                  <input
                    type="checkbox"
                    style={{ width: 18, minHeight: 18 }}
                    checked={ack}
                    onChange={(e) => setAck(e.target.checked)}
                  />
                  Search queries go to {spec(adding)?.name}; switch it on
                </label>
              )}
              <a className="note" href={spec(adding)?.docs} target="_blank" rel="noreferrer">
                Their API docs
              </a>
              <button type="submit" className="btn" disabled={!key.trim()}>
                Add
              </button>
            </>
          )}
        </form>
      )}
      {msg && <p className="note">{msg}</p>}
      {err && <p className="err">{err}</p>}
    </div>
  );
}
