"use client";
import { useCallback, useEffect, useState } from "react";
import { api } from "@/lib/client";

interface Opt {
  id: string;
  label: string;
  local: boolean;
}
interface UseRow {
  use: string;
  label: string;
  fallbacks: string[];
  options: Opt[];
}

/**
 * Backup models per use and the second-opinion checker (Settings › Model sources). The lists only offer models the use
 * is allowed to call, so on-prem a cloud model appears only where OpenRouter was allowed for that use.
 */
export function BackupModels(p: { saas: boolean }) {
  const [data, setData] = useState<{ uses: UseRow[]; checkerModel: string | null } | null>(null);
  const [err, setErr] = useState("");
  const [saved, setSaved] = useState("");
  const load = useCallback(async () => setData(await api("/api/settings/model-fallbacks")), []);
  useEffect(() => {
    load().catch((e) => setErr(e.message));
  }, [load]);

  async function save(json: Record<string, unknown>) {
    setErr("");
    setSaved("");
    try {
      await api("/api/settings/model-fallbacks", { method: "PATCH", json });
      setSaved("Saved");
    } catch (e) {
      setErr((e as Error).message);
    }
    await load().catch(() => {});
  }

  if (!data) return <p className="note">{err || "Loading…"}</p>;
  const ask = data.uses.find((u) => u.use === "ask");
  return (
    <>
      <div className="card">
        <h3>Backup models</h3>
        <p className="note">
          When the main model for a use takes too long, has a server error, is rate limited or answers with nothing, the
          next backup is tried, in order. The answer says which model replied.{" "}
          {p.saas
            ? "On app.inferazo.com the backups are its other open models (zero-retention providers only)."
            : "Only models allowed for the use are offered: a cloud source appears only where OpenRouter is allowed for that use."}
        </p>
        {err && <p className="err">{err}</p>}
        <p className="ok" aria-live="polite">
          {saved}
        </p>
        <div style={{ overflowX: "auto" }}>
          <table>
            <thead>
              <tr>
                <th>Use</th>
                <th>Backups, in order</th>
              </tr>
            </thead>
            <tbody>
              {data.uses.map((u) => (
                <tr key={u.use}>
                  <td>{u.label}</td>
                  <td>
                    {u.options.length < 2 ? (
                      <span className="note">Add another model source to have a backup.</span>
                    ) : (
                      <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                        {[0, 1, 2].map((i) =>
                          i <= u.fallbacks.length ? (
                            <select
                              key={i}
                              aria-label={`${u.label}: backup ${i + 1}`}
                              value={u.fallbacks[i] ?? ""}
                              style={{ width: "auto" }}
                              onChange={(e) => {
                                const next = [...u.fallbacks];
                                if (e.target.value) next[i] = e.target.value;
                                else next.splice(i);
                                save({ use: u.use, fallbacks: next.filter(Boolean) });
                              }}
                            >
                              <option value="">{i === 0 ? "No backup" : "None"}</option>
                              {u.options.map((o) => (
                                <option key={o.id} value={o.id}>
                                  {o.label}
                                  {o.local ? "" : " (cloud)"}
                                </option>
                              ))}
                            </select>
                          ) : null,
                        )}
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      <div className="card">
        <h3>
          <label htmlFor="checker-model" style={{ margin: 0, font: "inherit", color: "inherit" }}>
            Second opinion
          </label>
        </h3>
        <p className="note">
          A second model reviews each chat answer against the question and its sources, and lists possible issues under
          the answer. It never changes the answer. Each check is one more model call (in the Activity log). A bot can
          have its own checker in its settings.
        </p>
        <select
          id="checker-model"
          value={data.checkerModel ?? ""}
          onChange={(e) => save({ checkerModel: e.target.value || null })}
        >
          <option value="">Off</option>
          {(ask?.options ?? []).map((o) => (
            <option key={o.id} value={o.id}>
              {o.label}
              {o.local ? "" : " (cloud)"}
            </option>
          ))}
        </select>
      </div>
    </>
  );
}
