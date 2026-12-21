"use client";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { api, fmtDate } from "@/lib/client";
import { TeamsGraphFetch, TeamsGraphSettings } from "./teams-graph";
import { ZoomSdkSettings } from "./zoom-sdk";

const STATUS: Record<string, string> = {
  queued: "Waiting to start",
  fetching: "Asking Microsoft Teams",
  joining: "Joining",
  waiting: "In the lobby",
  recording: "In the meeting, recording",
  done: "Done: note drafted",
  failed: "Could not finish",
  cancelled: "Cancelled",
};

/**
 * Scribe → Meetings. A visible bot joins a Teams, Zoom or Jitsi meeting as "Inferazo notes (recording)", says so in
 * the chat, records the sound and the participant list, leaves at the end, and Scribe drafts the meeting note.
 */
export default function Meetings() {
  const [d, setD] = useState<any>(null);
  const [url, setUrl] = useState("");
  const [title, setTitle] = useState("");
  const [consent, setConsent] = useState(false);
  const [err, setErr] = useState("");
  const load = useCallback(async () => setD(await api("/api/meetings")), []);
  useEffect(() => {
    load().catch((e) => setErr(e.message));
    const t = setInterval(() => load().catch(() => {}), 5000);
    return () => clearInterval(t);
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
  if (!d) return <p className="note">{err || "Loading…"}</p>;
  if (!d.runsHere)
    return (
      <>
        <h1>Meeting notes</h1>
        <p className="note">
          Runs on your own server: the meeting bot runs a browser on the server, so it is not part of the shared hosted
          trial.
        </p>
      </>
    );
  const s = d.settings;
  return (
    <>
      <h1>Meeting notes</h1>
      <p className="note">
        A bot joins the meeting as a visible participant named <strong>{d.botName}</strong>, posts in the meeting chat
        that it is recording, records the meeting's sound and who was there, and leaves when the meeting ends or when
        someone removes it. Scribe then drafts the note with the General meeting template. Notes land in{" "}
        <Link href="/ask/scribe">Scribe</Link>.
      </p>
      {err && <p className="err">{err}</p>}

      {d.admin && (
        <div className="card">
          <h3>Settings (admins)</h3>
          <label style={{ fontWeight: 400 }}>
            <input
              type="checkbox"
              checked={s.enabled}
              onChange={(e) =>
                run(() => api("/api/meetings/settings", { method: "PATCH", json: { enabled: e.target.checked } }))
              }
            />{" "}
            Meeting bot on for this workspace
          </label>
          <label htmlFor="mt-cal">Join meetings marked “Inferazo notes” from this calendar</label>
          <select
            id="mt-cal"
            value={s.calendarConnectorId ?? ""}
            onChange={(e) =>
              run(() =>
                api("/api/meetings/settings", {
                  method: "PATCH",
                  json: { calendarConnectorId: e.target.value || null },
                }),
              )
            }
          >
            <option value="">None</option>
            {d.calendars.map((c: any) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
          <p className="note">
            Put “Inferazo notes” in an event's title (or, in Outlook, its category) and the bot joins its online-meeting
            link at the start time. Checked every minute.{" "}
            {s.calendarConnectorId && (
              <button
                type="button"
                className="btn g small"
                onClick={() => run(() => api("/api/meetings/calendar", { method: "POST" }))}
              >
                Check now
              </button>
            )}
          </p>
        </div>
      )}

      {d.admin && <ZoomSdkSettings current={s.zoomSdk} run={run} />}
      {d.admin && <TeamsGraphSettings current={s.teamsGraph} run={run} />}
      {s.teamsGraph && <TeamsGraphFetch run={run} />}

      {s.enabled ? (
        <div className="card">
          <h3>Send the bot to a meeting</h3>
          <label htmlFor="mt-url">Meeting link (Teams, Zoom or Jitsi)</label>
          <input
            id="mt-url"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="https://teams.microsoft.com/l/meetup-join/…"
          />
          <label htmlFor="mt-title">Meeting title (for the note)</label>
          <input
            id="mt-title"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="e.g. Kiln project weekly"
          />
          <p className="am">
            Only send the bot with the organiser's knowledge. It always shows as “{d.botName}” in the participant list
            and announces itself in the chat; anyone can remove it. Some places need everyone's consent to record.
          </p>
          <label style={{ fontWeight: 400 }}>
            <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} /> The organiser
            knows the bot will join and record
          </label>
          <div className="row" style={{ marginTop: 8 }}>
            <button
              type="button"
              className="btn"
              disabled={!url || !consent}
              onClick={() =>
                run(async () => {
                  await api("/api/meetings", { method: "POST", json: { url, title, consent } });
                  setUrl("");
                  setTitle("");
                  setConsent(false);
                })
              }
            >
              Join now
            </button>
          </div>
        </div>
      ) : (
        <p className="note">An admin has not switched the meeting bot on.</p>
      )}

      <h3>Meetings</h3>
      <table>
        <thead>
          <tr>
            <th>Meeting</th>
            <th>Status</th>
            <th>Who was there</th>
            <th>Note</th>
          </tr>
        </thead>
        <tbody>
          {d.meetings.length === 0 && (
            <tr>
              <td colSpan={4} className="note">
                None yet.
              </td>
            </tr>
          )}
          {d.meetings.map((m: any) => (
            <tr key={m.id}>
              <td>
                {m.title}
                <div className="note">
                  {m.platform} ·{" "}
                  {m.source === "calendar"
                    ? `calendar, ${fmtDate(m.startsAt)}`
                    : `${m.source === "graph" ? "from Teams' own transcript, " : ""}${fmtDate(m.createdAt)}`}
                </div>
              </td>
              <td>
                {STATUS[m.status] ?? m.status}
                {m.error && <div className="note">{m.error}</div>}
              </td>
              <td className="note">{(m.participants ?? []).join(", ") || "—"}</td>
              <td>{m.scribeNoteId ? <Link href="/ask/scribe">Open in Scribe</Link> : "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}
