"use client";
import { useState } from "react";
import { api } from "@/lib/client";

type Run = (fn: () => Promise<unknown>) => Promise<void>;

/** Admins: the customer's own Entra app for reading Teams transcripts and recordings (docs/meetings.md). */
export function TeamsGraphSettings(p: { current: { directoryId: string; clientId: string } | null; run: Run }) {
  const [directoryId, setDirectoryId] = useState(p.current?.directoryId ?? "");
  const [clientId, setClientId] = useState(p.current?.clientId ?? "");
  const [clientSecret, setClientSecret] = useState("");
  const [asking, setAsking] = useState(false);
  return (
    <div className="card">
      <h3>Microsoft Teams through Microsoft Graph (admins)</h3>
      <p className="note">
        Microsoft's official route: nothing joins the meeting. Your own app registration in Microsoft Entra reads the
        transcript (or the recording) Teams made, after the meeting, for meetings organised by people in your Microsoft
        365. It needs admin consent for OnlineMeetings.Read.All, OnlineMeetingTranscript.Read.All and
        OnlineMeetingRecording.Read.All, and a Teams application access policy for the organisers. The steps are in
        docs/meetings.md. {p.current ? "Connected." : "Not connected."}
      </p>
      <label htmlFor="tg-dir">Directory (tenant) ID</label>
      <input id="tg-dir" value={directoryId} onChange={(e) => setDirectoryId(e.target.value)} autoComplete="off" />
      <label htmlFor="tg-app">Application (client) ID</label>
      <input id="tg-app" value={clientId} onChange={(e) => setClientId(e.target.value)} autoComplete="off" />
      <label htmlFor="tg-secret">Client secret {p.current ? "(leave empty to keep the saved one)" : ""}</label>
      <input
        id="tg-secret"
        type="password"
        value={clientSecret}
        onChange={(e) => setClientSecret(e.target.value)}
        autoComplete="off"
      />
      <p className="note">
        The secret is stored encrypted on this server and is sent only to Microsoft's sign-in service. Saving checks it
        with Microsoft first.
      </p>
      <div className="row">
        <button
          type="button"
          className="btn"
          disabled={!directoryId || !clientId || (!p.current && !clientSecret)}
          onClick={() =>
            p.run(async () => {
              await api("/api/meetings/settings", {
                method: "PATCH",
                json: { teamsGraph: { directoryId, clientId, clientSecret: clientSecret || undefined } },
              });
              setClientSecret("");
            })
          }
        >
          Check and save
        </button>
        {p.current && (
          <button
            type="button"
            className="btn g"
            onClick={() => {
              if (!asking) return setAsking(true);
              setAsking(false);
              p.run(() => api("/api/meetings/settings", { method: "PATCH", json: { teamsGraph: null } }));
            }}
          >
            {asking ? "Yes, disconnect and delete the secret" : "Disconnect"}
          </button>
        )}
      </div>
    </div>
  );
}

/** Anyone: get the notes of a Teams meeting that was transcribed or recorded in Teams. */
export function TeamsGraphFetch(p: { run: Run }) {
  const [url, setUrl] = useState("");
  const [organiser, setOrganiser] = useState("");
  const [title, setTitle] = useState("");
  const [consent, setConsent] = useState(false);
  return (
    <div className="card">
      <h3>Get notes from a Teams meeting that already happened</h3>
      <p className="note">
        For meetings organised in your own Microsoft 365 where someone started transcription or recording. No bot joins.
        Teams makes the transcript available a few minutes after the meeting ends.
      </p>
      <label htmlFor="tf-url">Teams meeting link</label>
      <input
        id="tf-url"
        value={url}
        onChange={(e) => setUrl(e.target.value)}
        placeholder="https://teams.microsoft.com/l/meetup-join/…"
      />
      <label htmlFor="tf-org">Organiser's Microsoft 365 sign-in address</label>
      <input
        id="tf-org"
        value={organiser}
        onChange={(e) => setOrganiser(e.target.value)}
        placeholder="name@company.com"
      />
      <label htmlFor="tf-title">Meeting title (optional; Teams' own title is used otherwise)</label>
      <input id="tf-title" value={title} onChange={(e) => setTitle(e.target.value)} />
      <label style={{ fontWeight: 400 }}>
        <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} /> The meeting was
        transcribed or recorded in Teams with everyone's knowledge
      </label>
      <div className="row" style={{ marginTop: 8 }}>
        <button
          type="button"
          className="btn"
          disabled={!url || !organiser || !consent}
          onClick={() =>
            p.run(async () => {
              await api("/api/meetings/teams", { method: "POST", json: { url, organiser, title, consent } });
              setUrl("");
              setTitle("");
              setConsent(false);
            })
          }
        >
          Get the notes
        </button>
      </div>
    </div>
  );
}
