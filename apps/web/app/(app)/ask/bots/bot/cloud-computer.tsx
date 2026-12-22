"use client";
import { useCallback, useEffect, useState } from "react";
import { api, fmtDate } from "@/lib/client";
import { askConfirm, showToast } from "@/lib/in-page-dialog";

/** GET /api/bots/<id>/computer/cloud (lib/server/computer-runtime.ts computerInfo). */
interface CloudInfo {
  runsHere: boolean;
  exists: boolean;
  presence: "online" | "offline" | "waking";
  label: string;
  busy: boolean;
  homeBytes: number | null;
  homeCapBytes: number | null;
  homeFull: boolean;
  snapshots: { at: string; bytes: number }[];
  lastUsedAt: string | null;
  keepsLogins: boolean;
  limits: { minutes: number; maxSteps: number; idleMinutes: number; staleDays: number; maxRunning: number };
  canChange: boolean;
}

const size = (n: number | null) =>
  n === null
    ? "—"
    : n >= 1024 ** 3
      ? `${(n / 1024 ** 3).toFixed(1)} GB`
      : n >= 1024 ** 2
        ? `${Math.round(n / 1024 ** 2)} MB`
        : `${Math.max(1, Math.round(n / 1024))} KB`;

/**
 * The bot's "Cloud computer" settings, in Grok Bot's words: its state, Update computer (installed apps are removed;
 * files and logins stay) and Reset computer (restores the last snapshot; asks first, in the page).
 */
export function CloudComputerCard({ botId, botName }: { botId: string; botName: string }) {
  const [info, setInfo] = useState<CloudInfo | null>(null);
  const [busy, setBusy] = useState<"" | "reset" | "update">("");
  const [err, setErr] = useState("");

  const load = useCallback(async () => {
    try {
      setInfo(await api<CloudInfo>(`/api/bots/${botId}/computer/cloud`));
    } catch (e) {
      setErr((e as Error).message);
    }
  }, [botId]);

  useEffect(() => {
    void load();
  }, [load]);

  if (!info || !info.runsHere) return null;

  const act = async (what: "reset" | "update") => {
    if (
      what === "reset" &&
      !(await askConfirm({
        title: "Reset computer?",
        message: `${botName}'s computer goes back to its last snapshot${
          info.snapshots[0] ? ` (${fmtDate(info.snapshots[0].at)})` : ""
        }. Recent changes may be lost.`,
        confirmLabel: "Reset",
        danger: true,
      }))
    )
      return;
    setBusy(what);
    setErr("");
    try {
      setInfo(await api<CloudInfo>(`/api/bots/${botId}/computer/${what}`, { method: "POST" }));
      showToast(what === "reset" ? "The computer was reset to its last snapshot" : "The computer was updated");
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy("");
    }
  };

  return (
    <div className="card" style={{ marginTop: 14 }}>
      <h3>Cloud computer</h3>
      <p className="note">
        {botName}'s computer: <b className={info.presence === "online" ? "ok" : ""}>{info.label}</b>
        {info.busy ? " · working on a task" : ""}. Files
        {info.keepsLogins ? " and logins" : ""} stay between tasks
        {info.keepsLogins ? "" : " (app.inferazo.com never keeps logins)"}. A task runs for up to {info.limits.minutes}{" "}
        minutes; the computer goes to sleep {info.limits.idleMinutes} minutes after its last task and wakes up for the
        next one.
        {info.limits.staleDays > 0 ? ` It is deleted after ${info.limits.staleDays} days without a task.` : ""} It never
        solves CAPTCHAs, keeps to daily sending limits and respects robots.txt:{" "}
        <a href="/acceptable-use" target="_blank" rel="noreferrer">
          what the computer will not do
        </a>
        .
      </p>
      {info.exists ? (
        <p className="note">
          Files: {size(info.homeBytes)}
          {info.homeCapBytes ? ` of ${size(info.homeCapBytes)}` : ""}
          {info.homeFull ? " — full: reset or update it before its next task" : ""}. Snapshots:{" "}
          {info.snapshots.length
            ? info.snapshots.map((s) => `${fmtDate(s.at)} (${size(s.bytes)})`).join(", ")
            : "none yet (one is taken after a task finishes)"}
          .
        </p>
      ) : (
        <p className="note">It gets its computer with its first task that needs one.</p>
      )}
      <div className="row" style={{ gap: 12, flexWrap: "wrap", alignItems: "center", marginTop: 8 }}>
        <div style={{ flex: "1 1 240px" }}>
          <b>Update computer</b>
          <div className="note">Installed apps are removed. Files and logins stay.</div>
        </div>
        <button type="button" className="btn g" disabled={!info.canChange || !!busy} onClick={() => void act("update")}>
          {busy === "update" ? "Updating…" : "Update"}
        </button>
      </div>
      <div className="row" style={{ gap: 12, flexWrap: "wrap", alignItems: "center", marginTop: 8 }}>
        <div style={{ flex: "1 1 240px" }}>
          <b>Reset computer</b>
          <div className="note">Restores your last snapshot. Recent changes may be lost.</div>
        </div>
        <button
          type="button"
          className="btn g rd"
          style={{ borderColor: "var(--rd)" }}
          disabled={!info.canChange || !info.snapshots.length || !!busy}
          onClick={() => void act("reset")}
        >
          {busy === "reset" ? "Resetting…" : "Reset"}
        </button>
      </div>
      {err && (
        <p className="rd" role="alert">
          {err}
        </p>
      )}
    </div>
  );
}
