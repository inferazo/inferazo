"use client";
import { useEffect, useState } from "react";
import { api } from "@/lib/client";
import { PREFS_EVENT } from "../prefs-applier";

type Prefs = {
  theme?: string;
  density?: string;
  defaultBotId?: string | null;
  notify?: { approvals?: boolean; mentions?: boolean };
};

/** Preferences: theme, density, default bot and which notifications reach this person's devices. */
export function Preferences() {
  const [p, setP] = useState<Prefs | null>(null);
  const [bots, setBots] = useState<{ id: string; name: string }[]>([]);
  const [msg, setMsg] = useState("");
  useEffect(() => {
    api("/api/me/prefs")
      .then((r) => setP(r.prefs))
      .catch(() => setP({}));
    api("/api/bots")
      .then((r) => setBots(r.bots))
      .catch(() => {});
  }, []);
  if (!p) return null;
  const save = async (change: Record<string, unknown>) => {
    try {
      const r = await api("/api/me/prefs", { method: "PATCH", json: change });
      setP(r.prefs);
      setMsg("Saved");
      window.dispatchEvent(
        new CustomEvent(PREFS_EVENT, {
          detail: { theme: r.prefs.theme ?? "dark", density: r.prefs.density ?? "comfortable" },
        }),
      );
    } catch (e) {
      setMsg((e as Error).message);
    }
  };
  return (
    <div className="card">
      <h3>Preferences</h3>
      <label htmlFor="pref-theme">Theme</label>
      <select id="pref-theme" value={p.theme ?? "dark"} onChange={(e) => save({ theme: e.target.value })}>
        <option value="dark">Dark</option>
        <option value="light">Light</option>
        <option value="system">Same as this device</option>
      </select>
      <label htmlFor="pref-density">Density</label>
      <select id="pref-density" value={p.density ?? "comfortable"} onChange={(e) => save({ density: e.target.value })}>
        <option value="comfortable">Comfortable</option>
        <option value="compact">Compact: more on the screen</option>
      </select>
      <label htmlFor="pref-bot">Default bot</label>
      <select
        id="pref-bot"
        value={p.defaultBotId ?? ""}
        onChange={(e) => save({ defaultBotId: e.target.value || null })}
      >
        <option value="">None: Bots opens on the general room</option>
        {bots.map((b) => (
          <option key={b.id} value={b.id}>
            {b.name}
          </option>
        ))}
      </select>
      <p className="note">Bots opens on your conversation with this bot.</p>
      <fieldset style={{ border: 0, padding: 0, margin: "12px 0 0" }}>
        <legend>Notifications on your devices</legend>
        {(
          [
            ["approvals", "Approvals waiting for me"],
            ["mentions", "Messages that @mention me"],
          ] as const
        ).map(([k, label]) => (
          <label key={k} style={{ display: "block" }}>
            <input
              type="checkbox"
              checked={p.notify?.[k] !== false}
              onChange={(e) => save({ notify: { [k]: e.target.checked } })}
            />{" "}
            {label}
          </label>
        ))}
        <p className="note">
          Turn notifications on for a device on the Approvals page. Needs attention always lists both.
        </p>
      </fieldset>
      {msg && (
        <p className="note" role="status">
          {msg}
        </p>
      )}
    </div>
  );
}
