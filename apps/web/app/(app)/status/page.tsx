"use client";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { api, fmtDate } from "@/lib/client";

interface Row {
  key: string;
  label: string;
  detail: string;
  state: "ok" | "down" | "off" | "warn";
  ms: number | null;
  version?: string | null;
}

const PILL: Record<Row["state"], [string, string]> = {
  ok: ["ok", "Running"],
  down: ["rd", "Down"],
  warn: ["am", "Needs you"],
  off: ["", "Off"],
};

function ServiceRows({ rows }: { rows: Row[] }) {
  return (
    <>
      {rows.map((r) => (
        <div key={r.key} className="row" style={{ justifyContent: "space-between" }}>
          <div>
            <b>{r.label}</b> <span className="note">{r.detail}</span>
            {r.version && <span className="note"> · v{r.version}</span>}
          </div>
          <span className={`pill ${PILL[r.state][0]}`}>{PILL[r.state][1]}</span>
        </div>
      ))}
    </>
  );
}

const gb = (mb: number) => `${(mb / 1000).toFixed(mb >= 10_000 ? 0 : 1)} GB`;

/** Status (S.status): services, model, how busy, last backup, versions; GPU/RAM/disk for admins on-prem. */
export default function Status() {
  const [d, setD] = useState<any>(null);
  const [err, setErr] = useState("");
  const load = useCallback(async () => {
    try {
      setD(await api("/api/status"));
      setErr("");
    } catch (e) {
      setErr((e as Error).message);
    }
  }, []);
  useEffect(() => {
    load();
    const t = setInterval(load, 30_000);
    return () => clearInterval(t);
  }, [load]);

  if (!d) return <p className="note">{err || "Checking services…"}</p>;
  const host = d.host;
  return (
    <>
      <h1 className={d.ok ? "" : "rd"}>{d.headline}</h1>
      <p className="note">
        {d.mode === "saas"
          ? "app.inferazo.com · answers come from open models through OpenRouter's zero-data-retention providers"
          : "This server · office network"}
        {d.cloudOn && (
          <>
            {" "}
            · <span className="pill rd">Cloud on</span> OpenRouter is allowed for: {d.cloudUses.join(", ")}. Change this
            in <Link href="/settings/models">Model sources</Link>.
          </>
        )}
      </p>
      {err && <p className="err">{err}</p>}
      <div className="kpis">
        <div className="kpi">
          <small>Model loaded</small>
          <strong>{d.model.name ?? "—"}</strong>
          <small>{d.model.source}</small>
        </div>
        <div className="kpi">
          <small>People active today</small>
          <strong>{d.kpis.peopleActiveToday}</strong>
        </div>
        <div className="kpi">
          <small>Answers today</small>
          <strong>{d.kpis.answersToday}</strong>
        </div>
        <div className="kpi">
          <small>Last backup</small>
          <strong className={d.kpis.lastBackup || d.mode === "saas" ? "" : "am"}>
            {d.kpis.lastBackup ? fmtDate(d.kpis.lastBackup.at) : d.mode === "saas" ? "By Inferazo" : "None yet"}
          </strong>
          {d.kpis.lastBackup?.location && <small>{d.kpis.lastBackup.location}</small>}
        </div>
      </div>

      <h2>Services</h2>
      <ServiceRows rows={d.services} />
      {d.update && (
        <div className="row" style={{ justifyContent: "space-between" }}>
          <div>
            <b>Update available</b> <span className="note">Recipe {d.update.version} · signed and verified</span>
          </div>
          <Link className="pill am" href="/updates">
            Review
          </Link>
        </div>
      )}

      <h2>Connectors</h2>
      {d.connectors.length === 0 ? (
        <p className="note">
          None connected. <Link href="/connectors">Connectors</Link>
        </p>
      ) : (
        <ServiceRows rows={d.connectors} />
      )}
      {d.kpis.computersRunning > 0 && (
        <p className="note">
          {d.kpis.computersRunning} agent computer{d.kpis.computersRunning === 1 ? "" : "s"} running. See{" "}
          <Link href="/settings/computer">Bot's computer</Link>.
        </p>
      )}

      {d.deskHost && <DeskHost h={d.deskHost} />}

      <h2>Hardware</h2>
      {host ? (
        <>
          {host.gpus.length === 0 && <p className="note">{host.gpuNote}</p>}
          {host.gpus.map((g: any, i: number) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: GPUs are listed in nvidia-smi's fixed order
            <div key={`${g.name}-${i}`} style={{ marginBottom: 12 }}>
              <p className="note" style={{ margin: 0 }}>
                Graphics card memory, {g.name}: {gb(g.memoryUsedMb)} used of {gb(g.memoryTotalMb)}
                {g.utilizationPct !== null && ` · ${g.utilizationPct}% busy`}
                {g.driver && ` · driver ${g.driver}`}
              </p>
              <div className="meter">
                <b style={{ width: `${Math.min(100, (g.memoryUsedMb / Math.max(1, g.memoryTotalMb)) * 100)}%` }} />
              </div>
            </div>
          ))}
          <p className="note" style={{ margin: 0 }}>
            System memory: {gb(host.ramTotalMb - host.ramFreeMb)} used of {gb(host.ramTotalMb)} · {host.cpus} processor
            threads · {host.cpuModel}
          </p>
          <div className="meter">
            <b style={{ width: `${((host.ramTotalMb - host.ramFreeMb) / host.ramTotalMb) * 100}%` }} />
          </div>
          {host.diskTotalGb !== null && (
            <>
              <p className="note" style={{ margin: "12px 0 0" }}>
                Disk (files): {host.diskFreeGb} GB free of {host.diskTotalGb} GB
              </p>
              <div className="meter">
                <b
                  style={{ width: `${((host.diskTotalGb - host.diskFreeGb) / Math.max(1, host.diskTotalGb)) * 100}%` }}
                />
              </div>
            </>
          )}
        </>
      ) : (
        <p className="note">Not shown: {d.hostHidden}.</p>
      )}

      <h2>Versions</h2>
      <table>
        <tbody>
          {Object.entries(d.versions as Record<string, string | null>).map(([k, v]) => (
            <tr key={k}>
              <td>{k}</td>
              <td className="note">{v ?? "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="note" style={{ marginTop: 10 }}>
        Refreshes every 30 seconds. Nothing on this page calls a model or sends data out.
      </p>
    </>
  );
}

const ISOLATION: Record<string, string> = {
  vm: "each desktop in its own microVM on the desk host",
  gvisor: "containers under gVisor",
  runc: "plain containers",
  fake: "test desktops",
};

/** The bot computers' isolation and the desk host's alerts (docs/security/desk-isolation.md). */
function DeskHost({ h }: { h: any }) {
  return (
    <>
      <h2>Bot computers' isolation</h2>
      <p className="note">
        {ISOLATION[h.isolation] ?? h.isolation}
        {h.up === true && ` · desk host up, ${h.running} of ${h.slots} desktops in use`}
        {h.up === false && (
          <>
            {" · "}
            <span className="rd">desk host not answering</span> ({h.error})
          </>
        )}
      </p>
      {h.refused && <p className="err">{h.refused}</p>}
      {h.unsafeOverride && (
        <p className="err">
          DESKS_UNSAFE_RUNC=1: desktops run in plain containers on a shared server. Set up the desk host and remove it.
        </p>
      )}
      {h.alerts.length > 0 && (
        <table>
          <tbody>
            {h.alerts.map((a: any, i: number) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: alerts have no id; the list is newest first and fixed
              <tr key={`${a.at}-${i}`}>
                <td className="note">{fmtDate(a.at)}</td>
                <td>
                  <span className={`pill ${a.level === "critical" ? "rd" : "am"}`}>{a.kind}</span>
                </td>
                <td>{a.detail}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {h.up === true && h.alerts.length === 0 && <p className="note">No alerts.</p>}
    </>
  );
}
