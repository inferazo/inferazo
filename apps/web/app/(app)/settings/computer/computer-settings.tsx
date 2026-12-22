"use client";
import { useState } from "react";
import { api } from "@/lib/client";

export interface Settings {
  allow: string[];
  allowInternal: boolean;
  maxFileMb: number;
  types: string[];
  libraryQuotaGb: number;
  terminalBots: string[];
  alwaysAsk: string[];
}
export interface SettingsLimits {
  mode: "saas" | "onprem";
  maxFileMbCap: number;
  defaultMaxFileMb: number;
  libraryQuotaFixed: boolean;
  internalAllowed: boolean;
  fileTypes: { id: string; label: string; optIn: boolean }[];
}

/**
 * Admins: the sites the computer may open (no limit on how many; *.example.com for subdomains), internal sites on an
 * install, and downloads (largest file, file types, Library limit). Inferazo Cloud takes public sites only and
 * files up to 500 MB; the server refuses anything else and says why.
 */
export function ComputerSettingsCard(p: {
  settings: Settings;
  limits: SettingsLimits;
  bots: { id: string; name: string }[];
  busy: string;
  act: (key: string, fn: () => Promise<unknown>) => Promise<void>;
  onSaved: () => Promise<unknown>;
}) {
  const [allowText, setAllowText] = useState(p.settings.allow.join("\n"));
  const [internal, setInternal] = useState(p.settings.allowInternal);
  const [maxMb, setMaxMb] = useState(String(p.settings.maxFileMb));
  const [types, setTypes] = useState<string[]>(p.settings.types);
  const [quota, setQuota] = useState(String(p.settings.libraryQuotaGb));
  const [saved, setSaved] = useState("");
  const [termBots, setTermBots] = useState<string[]>(p.settings.terminalBots ?? []);
  const [askText, setAskText] = useState((p.settings.alwaysAsk ?? []).join("\n"));
  const L = p.limits;
  const sites = allowText.split(/[\s,]+/).filter(Boolean).length;

  const save = () =>
    p.act("settings", async () => {
      setSaved("");
      const r = await api<{ settings: Settings }>("/api/computers/settings", {
        method: "PUT",
        json: {
          allow: allowText,
          ...(L.internalAllowed ? { allowInternal: internal } : {}),
          maxFileMb: Number(maxMb),
          types,
          ...(L.libraryQuotaFixed ? {} : { libraryQuotaGb: Number(quota) }),
          terminalBots: termBots,
          alwaysAsk: askText,
        },
      });
      setAllowText(r.settings.allow.join("\n"));
      setTypes(r.settings.types);
      setSaved(`Saved: ${r.settings.allow.length} site${r.settings.allow.length === 1 ? "" : "s"}.`);
      await p.onSaved();
    });

  return (
    <div className="card" style={{ marginTop: 18 }} data-testid="computer-settings">
      <h3>Sites the computer may open</h3>
      <p className="note">
        One site per line, as many as you need: intranet.example.com, or *.example.com for every subdomain. The demo
        portal is always open. Everything else is blocked.{" "}
        {L.mode === "saas"
          ? "Hosted Inferazo opens public sites only: internal names, private addresses and our own services are refused, and addresses are checked again when the computer connects."
          : "Office sites on internal names or private addresses need “Allow internal sites”."}
      </p>
      <textarea
        aria-label="Allowed sites"
        value={allowText}
        onChange={(e) => setAllowText(e.target.value)}
        rows={6}
        style={{ width: "100%", fontFamily: "var(--mono, monospace)" }}
      />
      <p className="note" style={{ margin: "2px 0 8px" }}>
        {sites} site{sites === 1 ? "" : "s"}. Forms (POST, PUT, PATCH, DELETE) may go to these sites; the bot still asks
        before it submits, sends, signs in or deletes, and every one is logged in the session (method, site and path,
        never what was sent).
      </p>
      {L.internalAllowed && (
        <label className="row" style={{ gap: 6, alignItems: "center" }}>
          <input type="checkbox" checked={internal} onChange={(e) => setInternal(e.target.checked)} />
          Allow internal sites (office names like intranet or hr.corp, and private addresses such as 10.0.0.5)
        </label>
      )}

      <h3 style={{ marginTop: 14 }}>Downloads</h3>
      <p className="note">
        Files go to the computer's own downloads folder on disk and are deleted with it, unless someone saves them to
        the Library from the step log.
      </p>
      <label className="row" style={{ gap: 6, alignItems: "center" }}>
        Largest file
        <input
          type="number"
          min={1}
          max={L.maxFileMbCap}
          value={maxMb}
          onChange={(e) => setMaxMb(e.target.value)}
          style={{ width: 110 }}
          aria-label="Largest file in MB"
        />
        MB{" "}
        <span className="note">
          (default {L.defaultMaxFileMb} MB; at most {L.maxFileMbCap.toLocaleString("en-GB")} MB here)
        </span>
      </label>
      <fieldset style={{ border: 0, padding: 0, margin: "8px 0" }}>
        <legend className="note">File types the computer may download</legend>
        <div className="row" style={{ gap: 12, flexWrap: "wrap" }}>
          {L.fileTypes.map((t) => (
            <label key={t.id} className="row" style={{ gap: 4, alignItems: "center" }}>
              <input
                type="checkbox"
                checked={types.includes(t.id)}
                onChange={(e) => setTypes((cur) => (e.target.checked ? [...cur, t.id] : cur.filter((x) => x !== t.id)))}
              />
              {t.label}
            </label>
          ))}
        </div>
      </fieldset>
      <label className="row" style={{ gap: 6, alignItems: "center" }}>
        Library storage limit
        {L.libraryQuotaFixed ? (
          <b>{p.settings.libraryQuotaGb} GB</b>
        ) : (
          <>
            <input
              type="number"
              min={1}
              value={quota}
              onChange={(e) => setQuota(e.target.value)}
              style={{ width: 110 }}
              aria-label="Library storage limit in GB"
            />
            GB
          </>
        )}
      </label>
      <h3 style={{ marginTop: 14 }}>Terminal</h3>
      <p className="note">
        A bot with the terminal on can run commands in its own computer (unzip, pdftotext, grep, python3…), as an
        unprivileged user, with the same sites as its browser, for up to 2 minutes each. Off by default. A person
        approves installs, recursive or large deletes and anything that sends data out; add your own rules below.
      </p>
      {p.bots.length === 0 ? (
        <p className="note">No bots yet.</p>
      ) : (
        <div className="row" style={{ gap: 12, flexWrap: "wrap" }}>
          {p.bots.map((b) => (
            <label key={b.id} className="row" style={{ gap: 4, alignItems: "center" }}>
              <input
                type="checkbox"
                role="switch"
                aria-label={`Terminal for ${b.name}`}
                aria-checked={termBots.includes(b.id)}
                checked={termBots.includes(b.id)}
                onChange={(e) =>
                  setTermBots((cur) => (e.target.checked ? [...cur, b.id] : cur.filter((x) => x !== b.id)))
                }
              />
              {b.name}
            </label>
          ))}
        </div>
      )}
      <label className="note" style={{ display: "block", marginTop: 8 }}>
        Always ask before commands that contain (one per line; /regex/ for a pattern)
        <textarea
          aria-label="Always ask before commands that contain"
          value={askText}
          onChange={(e) => setAskText(e.target.value)}
          rows={3}
          placeholder={"python3\n/git\\s+commit/"}
          style={{ width: "100%", fontFamily: "var(--mono, monospace)" }}
        />
      </label>
      <div className="row" style={{ gap: 8, marginTop: 10, alignItems: "center" }}>
        <button type="button" className="btn g" disabled={p.busy !== ""} onClick={save}>
          {p.busy === "settings" ? "Saving…" : "Save"}
        </button>
        {saved && <span className="note ok">{saved}</span>}
      </div>
    </div>
  );
}

export interface SessionDownload {
  name: string;
  size: number;
  total: number | null;
  type: string | null;
  state: "in_progress" | "completed" | "canceled" | "blocked";
  reason: string | null;
  savedId: string | null;
  at: number;
}
export interface SessionRequest {
  method: string;
  host: string;
  path: string;
  size: number | null;
  at: number;
  via: string;
}

export function fileSize(n: number | null | undefined): string {
  const v = Number(n ?? 0);
  if (v < 1024) return `${v} bytes`;
  if (v < 1024 ** 2) return `${(v / 1024).toFixed(1)} KB`;
  if (v < 1024 ** 3) return `${(v / 1024 ** 2).toFixed(1)} MB`;
  return `${(v / 1024 ** 3).toFixed(2)} GB`;
}

/** The session's downloads, each with its progress and Save to Library; then the requests that sent something. */
export function SessionFiles(p: {
  id: string;
  downloads: SessionDownload[];
  requests: SessionRequest[];
  canSave: boolean;
  filesUntil: string | null;
  busy: string;
  act: (key: string, fn: () => Promise<unknown>) => Promise<void>;
}) {
  if (!p.downloads.length && !p.requests.length) return null;
  return (
    <div className="card" data-testid="session-files" style={{ marginBottom: 8 }}>
      {p.downloads.length > 0 && (
        <>
          <b>Downloads</b>
          {p.filesUntil && (
            <p className="note" style={{ margin: "2px 0 6px" }}>
              The computer keeps these files until {new Date(p.filesUntil).toLocaleTimeString()}; save the ones you want
              to the Library before then.{" "}
              <button
                type="button"
                className="btn g small"
                disabled={p.busy !== ""}
                onClick={() =>
                  p.act("discard", () => api(`/api/computer-sessions/${p.id}/discard-files`, { method: "POST" }))
                }
              >
                Discard them now
              </button>
            </p>
          )}
          <ul style={{ listStyle: "none", padding: 0, margin: "4px 0" }}>
            {p.downloads.map((f) => (
              <li key={`${f.at}:${f.name}`} className="row" style={{ gap: 8, alignItems: "center", padding: "3px 0" }}>
                <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}>{f.name}</span>
                <span className="note">
                  {f.type ? f.type.toUpperCase() : "unknown type"} ·{" "}
                  {f.state === "in_progress"
                    ? `${fileSize(f.size)}${f.total ? ` of ${fileSize(f.total)} (${Math.floor((f.size / f.total) * 100)}%)` : ""}`
                    : fileSize(f.size || f.total)}
                </span>
                {f.state === "in_progress" && f.total ? (
                  <progress max={f.total} value={f.size} style={{ width: 90 }} />
                ) : null}
                {f.state === "blocked" && <span className="rd note">Refused: {f.reason}</span>}
                {f.state === "canceled" && <span className="note">Cancelled</span>}
                {f.state === "completed" &&
                  (f.savedId ? (
                    <a className="note ok" href={`/api/library/files/${f.savedId}`}>
                      Saved to the Library
                    </a>
                  ) : p.canSave ? (
                    <button
                      type="button"
                      className="btn g small"
                      disabled={p.busy !== ""}
                      onClick={() =>
                        p.act(`save:${f.name}`, () =>
                          api(`/api/computer-sessions/${p.id}/downloads`, { method: "POST", json: { name: f.name } }),
                        )
                      }
                    >
                      {p.busy === `save:${f.name}` ? "Saving…" : "Save to Library"}
                    </button>
                  ) : null)}
              </li>
            ))}
          </ul>
        </>
      )}
      {p.requests.length > 0 && (
        <details>
          <summary className="note">
            {p.requests.length} request{p.requests.length === 1 ? "" : "s"} that sent something (method, site, path,
            size; never the contents)
          </summary>
          <table className="note" style={{ width: "100%" }}>
            <tbody>
              {p.requests
                .slice()
                .reverse()
                .map((r, i) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: a log, newest first
                  <tr key={i}>
                    <td>{new Date(r.at).toLocaleTimeString()}</td>
                    <td>{r.method}</td>
                    <td>{r.host}</td>
                    <td style={{ wordBreak: "break-all" }}>{r.path}</td>
                    <td>{r.size === null ? "?" : fileSize(r.size)}</td>
                  </tr>
                ))}
            </tbody>
          </table>
        </details>
      )}
    </div>
  );
}
