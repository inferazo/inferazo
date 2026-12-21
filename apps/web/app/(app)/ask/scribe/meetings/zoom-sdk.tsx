"use client";
import { useState } from "react";
import { api, fmtDate } from "@/lib/client";

type Run = (fn: () => Promise<unknown>) => Promise<void>;
interface Current {
  sdkKey: string;
  sdkVersion: string;
  termsAcceptedAt?: string;
  termsAcceptedBy?: string;
}

/** Admins: the customer's own Zoom Meeting SDK app (docs/meetings.md). With it, the bot joins Zoom through the SDK. */
export function ZoomSdkSettings(p: { current: Current | null; run: Run }) {
  const [sdkKey, setSdkKey] = useState(p.current?.sdkKey ?? "");
  const [sdkVersion, setSdkVersion] = useState(p.current?.sdkVersion ?? "");
  const [sdkSecret, setSdkSecret] = useState("");
  const [acceptTerms, setAcceptTerms] = useState(false);
  const [asking, setAsking] = useState(false);
  return (
    <div className="card">
      <h3>Zoom through the Zoom Meeting SDK (admins)</h3>
      <p className="note">
        Zoom's official route for bots. You create your own Meeting SDK app in the Zoom Marketplace and paste its Client
        ID and Client Secret here; the bot then joins Zoom meetings through Zoom's SDK as “Inferazo notes (recording)”
        instead of as a web guest. Without Zoom's approval of your app it can only join meetings hosted by your own Zoom
        account; for other organisations' meetings Zoom must review and approve the app first. The steps are in
        docs/meetings.md.{" "}
        {p.current
          ? `Connected${p.current.termsAcceptedBy ? ` (terms accepted by ${p.current.termsAcceptedBy}, ${fmtDate(p.current.termsAcceptedAt)})` : ""}.`
          : "Not connected: Zoom links are tried as a web guest, which Zoom often stops."}
      </p>
      <label htmlFor="zs-key">Client ID (SDK key)</label>
      <input id="zs-key" value={sdkKey} onChange={(e) => setSdkKey(e.target.value)} autoComplete="off" />
      <label htmlFor="zs-secret">
        Client Secret (SDK secret) {p.current ? "(leave empty to keep the saved one)" : ""}
      </label>
      <input
        id="zs-secret"
        type="password"
        value={sdkSecret}
        onChange={(e) => setSdkSecret(e.target.value)}
        autoComplete="off"
      />
      <label htmlFor="zs-ver">Meeting SDK for web version</label>
      <input
        id="zs-ver"
        value={sdkVersion}
        onChange={(e) => setSdkVersion(e.target.value)}
        placeholder="e.g. 3.13.2"
        autoComplete="off"
      />
      <p className="note">
        The Meeting SDK is Zoom's software under Zoom's own terms, not open source, and is not part of Inferazo. The
        bot's browser downloads this version, unchanged, from Zoom (source.zoom.us) each time it joins. Zoom retires old
        versions: update the number when Zoom says so. The secret is stored encrypted on this server and never leaves
        it; the bot gets a pass signed for one meeting only.
      </p>
      <label style={{ fontWeight: 400 }}>
        <input type="checkbox" checked={acceptTerms} onChange={(e) => setAcceptTerms(e.target.checked)} /> Our
        organisation accepts Zoom's terms for the Meeting SDK and for its Marketplace app
      </label>
      <div className="row" style={{ marginTop: 8 }}>
        <button
          type="button"
          className="btn"
          disabled={!sdkKey || !sdkVersion || !acceptTerms || (!p.current && !sdkSecret)}
          onClick={() =>
            p.run(async () => {
              await api("/api/meetings/settings", {
                method: "PATCH",
                json: { zoomSdk: { sdkKey, sdkVersion, sdkSecret: sdkSecret || undefined, acceptTerms } },
              });
              setSdkSecret("");
              setAcceptTerms(false);
            })
          }
        >
          Save
        </button>
        {p.current && (
          <button
            type="button"
            className="btn g"
            onClick={() => {
              if (!asking) return setAsking(true);
              setAsking(false);
              p.run(() => api("/api/meetings/settings", { method: "PATCH", json: { zoomSdk: null } }));
            }}
          >
            {asking ? "Yes, disconnect and delete the secret" : "Disconnect"}
          </button>
        )}
      </div>
    </div>
  );
}
