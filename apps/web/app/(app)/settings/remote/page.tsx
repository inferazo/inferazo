"use client";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { api, fmtDate } from "@/lib/client";
import type { ModeInfo, ProviderInfo, RemoteMode, RemoteProvider } from "@/lib/remote-access";

interface Settings {
  mode: RemoteMode;
  provider: RemoteProvider;
  relayHost: string;
  relayPort: number;
  tls: "acme" | "internal";
  requireStrongAuth: boolean;
  requireDevice: boolean;
  sessionHours: number;
}

interface Device {
  id: string;
  name: string;
  status: string;
  person: string | null;
  createdAt: string;
  joinedAt: string | null;
  lastSeenAt: string | null;
  lastIp: string | null;
}

interface View {
  settings: Settings;
  appUrl: string;
  addressProblem: string | null;
  entryReady: boolean;
  modes: ModeInfo[];
  providers: ProviderInfo[];
  relay: { frpsToml: string; commands: string } | null;
  devices: Device[];
  sessions: { email: string; device: string | null; address: string | null; signedInAt: string; endsAt: string }[];
  readiness: { people: number; withPasskey: number; sso: boolean };
  configProblem?: string | null;
}

interface Invite {
  name: string;
  link: string;
  qrSvg: string;
  expiresAt: string;
}

const STATUS: Record<string, string> = {
  invited: "Link not used yet",
  expired: "Link expired",
  active: "Added",
  revoked: "Revoked",
};

export default function RemoteAccess() {
  const [v, setV] = useState<View | null>(null);
  const [f, setF] = useState({ relayHost: "", relayPort: "7000", sessionHours: "12" });
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");
  const [health, setHealth] = useState<{ ok: boolean; steps: { step: string; ok: boolean; detail: string }[] } | null>(
    null,
  );
  const [checking, setChecking] = useState(false);
  const [dev, setDev] = useState({ name: "", email: "" });
  const [invite, setInvite] = useState<Invite | null>(null);
  const [confirmAll, setConfirmAll] = useState(false);

  const show = useCallback((d: View) => {
    setV(d);
    setF({
      relayHost: d.settings.relayHost,
      relayPort: String(d.settings.relayPort),
      sessionHours: String(d.settings.sessionHours),
    });
  }, []);
  const load = useCallback(async () => show(await api("/api/settings/remote")), [show]);
  useEffect(() => {
    load().catch((e) => setErr(e.message));
  }, [load]);

  async function run(fn: () => Promise<string | undefined>) {
    setErr("");
    setMsg("");
    try {
      setMsg((await fn()) ?? "Saved");
    } catch (e) {
      setErr((e as Error).message);
    }
  }

  const save = (body: Record<string, unknown>, done = "Saved") =>
    run(async () => {
      const d: View = await api("/api/settings/remote", { method: "PUT", json: body });
      show(d);
      return d.configProblem ? `${done}. ${d.configProblem}` : done;
    });

  async function check() {
    setChecking(true);
    setErr("");
    try {
      setHealth(await api("/api/settings/remote/health", { method: "POST" }));
    } catch (e) {
      setErr((e as Error).message);
    }
    setChecking(false);
  }

  if (!v) return <p className="note">{err || "Loading…"}</p>;
  const s = v.settings;
  const provider = v.providers.find((p) => p.provider === s.provider);
  const noStrong = v.readiness.people - v.readiness.withPasskey;
  return (
    <>
      <p className="note">
        <Link href="/settings">Settings</Link> / Remote access
      </p>
      <h1>Remote access</h1>
      <p className="note">
        Whether people can use Inferazo, and the phone web app, outside the office. Nothing is opened in the office
        firewall, and Inferazo (the company) is never in the path: the tunnel is yours. Setup steps are in the install's
        documentation (docs/remote-access.md).
      </p>
      {err && <p className="err">{err}</p>}
      {msg && <p className="note">{msg}</p>}

      {v.modes.map((m) => (
        <div className="card" key={m.mode} data-mode={m.mode}>
          <div className="row" style={{ justifyContent: "space-between", gap: 12 }}>
            <div>
              <h3>
                {m.title}
                {s.mode === m.mode ? " (current)" : ""}
              </h3>
              <p className="note">{m.summary}</p>
            </div>
            {s.mode !== m.mode && (
              <button
                type="button"
                className="btn g"
                onClick={() => save({ mode: m.mode }, `Remote access: ${m.title}`)}
              >
                Use {m.title}
              </button>
            )}
          </div>
          <ul className="note">
            {m.exposes.map((x) => (
              <li key={x}>{x}</li>
            ))}
          </ul>
        </div>
      ))}

      <div className="card">
        <h3>How this server is reached from outside</h3>
        <p className="note">
          People use the same address in the office and outside: <code>{v.appUrl}</code>
        </p>
        {v.addressProblem && <p className="err">{v.addressProblem}</p>}
        {!v.entryReady && (
          <p className="err">
            The remote entry is not installed on this server yet. Set REMOTE_INGRESS_SECRET in the server's env file and
            start the remote profile (docs/remote-access.md). Until then Away from home cannot be turned on.
          </p>
        )}
        <label htmlFor="prov">Connect through</label>
        <select
          id="prov"
          value={s.provider}
          onChange={(e) => save({ provider: e.target.value }, "Saved the way to connect")}
        >
          {v.providers.map((p) => (
            <option key={p.provider} value={p.provider}>
              {p.title}
            </option>
          ))}
        </select>
        {provider && (
          <>
            <p className={provider.selfHosted ? "note" : "err"}>
              <b>Who can see what:</b> {provider.sees}
            </p>
            <p className="note">
              Licences: {provider.licence} Start it on this server with{" "}
              <code>docker compose --profile {provider.profile} up -d</code>
            </p>
          </>
        )}
        {s.provider === "frp" && (
          <>
            <label htmlFor="rh">Your relay's address (a small VPS your office rents)</label>
            <input
              id="rh"
              placeholder="relay.yourfirm.com or 203.0.113.10"
              value={f.relayHost}
              onChange={(e) => setF({ ...f, relayHost: e.target.value })}
            />
            <label htmlFor="rp">Relay port</label>
            <input
              id="rp"
              style={{ maxWidth: 120 }}
              inputMode="numeric"
              value={f.relayPort}
              onChange={(e) => setF({ ...f, relayPort: e.target.value })}
            />
          </>
        )}
        {s.provider !== "cloudflare" && (
          <>
            <label htmlFor="tls">Certificate (TLS ends on this server)</label>
            <select id="tls" value={s.tls} onChange={(e) => save({ tls: e.target.value })}>
              <option value="acme">A public certificate, obtained by this server (Let's Encrypt)</option>
              <option value="internal">Your office's own certificate authority (devices must trust it)</option>
            </select>
          </>
        )}
        {s.provider === "frp" && (
          <div className="row" style={{ gap: 8, marginTop: 12 }}>
            <button
              type="button"
              className="btn"
              onClick={() => save({ relayHost: f.relayHost, relayPort: Number(f.relayPort) }, "Saved the relay")}
            >
              Save relay
            </button>
          </div>
        )}
        {v.relay && (
          <>
            <h3 style={{ marginTop: 16 }}>Set up the relay (once, on the VPS)</h3>
            <p className="note">The file holds the relay's password: only this server and the relay should have it.</p>
            <pre>{v.relay.frpsToml}</pre>
            <pre>{v.relay.commands}</pre>
          </>
        )}
        <div className="row" style={{ gap: 8, marginTop: 12 }}>
          <button type="button" className="btn g" onClick={check} disabled={checking}>
            {checking ? "Checking…" : "Check the connection"}
          </button>
        </div>
        {health && (
          <ul className="note" data-health={health.ok ? "ok" : "failed"}>
            {health.steps.map((x) => (
              <li key={x.step}>
                <b>
                  {x.ok ? "OK" : "Problem"}: {x.step}.
                </b>{" "}
                {x.detail}
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="card">
        <h3>Sign-ins from outside the office</h3>
        <p className="note">
          These apply only to people who come in through the remote entry. Every such sign-in, every refusal and every
          new device is written to the activity log, and sign-in attempts are limited to 20 per address in 10 minutes.
        </p>
        <label className="row" style={{ gap: 8 }}>
          <input
            type="checkbox"
            checked={s.requireStrongAuth}
            onChange={(e) => save({ requireStrongAuth: e.target.checked })}
          />
          Require a passkey or single sign-on (email links are refused)
        </label>
        {s.requireStrongAuth && noStrong > 0 && !v.readiness.sso && (
          <p className="note">
            {noStrong} of {v.readiness.people} people have no passkey yet. They add one in their profile while in the
            office; until then they cannot sign in from outside.
          </p>
        )}
        <label className="row" style={{ gap: 8 }}>
          <input
            type="checkbox"
            checked={s.requireDevice}
            onChange={(e) => save({ requireDevice: e.target.checked })}
          />
          Only on devices added below
        </label>
        <label htmlFor="sh">A remote session ends after (hours; office sessions last 7 days)</label>
        <div className="row" style={{ gap: 8 }}>
          <input
            id="sh"
            style={{ maxWidth: 120 }}
            inputMode="numeric"
            value={f.sessionHours}
            onChange={(e) => setF({ ...f, sessionHours: e.target.value })}
          />
          <button type="button" className="btn g" onClick={() => save({ sessionHours: Number(f.sessionHours) })}>
            Save
          </button>
        </div>
      </div>

      <div className="card">
        <h3>Devices</h3>
        <p className="note">
          Add a phone or laptop: it gets a link and a QR code that work once, for 48 hours. The person opens it on that
          device and then signs in.
          {s.mode === "lan" ? " In Same network only the link opens in the office, on the office Wi-Fi." : ""}
        </p>
        {s.mode === "off" ? (
          <p className="note">Devices can be added once remote access is on.</p>
        ) : (
          <form
            className="row"
            style={{ gap: 8, flexWrap: "wrap", alignItems: "end" }}
            onSubmit={(e) => {
              e.preventDefault();
              run(async () => {
                const i: Invite = await api("/api/settings/remote/devices", { method: "POST", json: dev });
                setInvite(i);
                setDev({ name: "", email: "" });
                await load();
                return `Link made for ${i.name}`;
              });
            }}
          >
            <div>
              <label htmlFor="dn">Device name</label>
              <input
                id="dn"
                placeholder="Amina's iPhone"
                value={dev.name}
                onChange={(e) => setDev({ ...dev, name: e.target.value })}
              />
            </div>
            <div>
              <label htmlFor="de">Only for this person (email, optional)</label>
              <input id="de" value={dev.email} onChange={(e) => setDev({ ...dev, email: e.target.value })} />
            </div>
            <button type="submit" className="btn" disabled={!dev.name.trim()}>
              Add a device
            </button>
          </form>
        )}
        {invite && (
          <div className="card" data-invite>
            <h3>Link for {invite.name}</h3>
            <p className="note">
              Shown once. Scan it with the phone's camera, or send the link to the person. It stops working on{" "}
              {fmtDate(invite.expiresAt)}.
            </p>
            {/* biome-ignore lint/performance/noImgElement: an inline SVG made by this server, not a remote image */}
            <img
              alt={`QR code to add ${invite.name}`}
              width={220}
              height={220}
              src={`data:image/svg+xml;utf8,${encodeURIComponent(invite.qrSvg)}`}
            />
            <p>
              <code style={{ wordBreak: "break-all" }}>{invite.link}</code>
            </p>
            <button type="button" className="btn g" onClick={() => setInvite(null)}>
              Done
            </button>
          </div>
        )}
        {v.devices.length > 0 && (
          <table>
            <thead>
              <tr>
                <th>Device</th>
                <th>Person</th>
                <th>State</th>
                <th>Last sign-in from outside</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {v.devices.map((d) => (
                <tr key={d.id}>
                  <td>{d.name}</td>
                  <td>{d.person ?? "Not signed in yet"}</td>
                  <td>{STATUS[d.status] ?? d.status}</td>
                  <td>{d.lastSeenAt ? `${fmtDate(d.lastSeenAt)}${d.lastIp ? ` from ${d.lastIp}` : ""}` : "Never"}</td>
                  <td>
                    {d.status !== "revoked" && (
                      <button
                        type="button"
                        className="btn g"
                        onClick={() =>
                          run(async () => {
                            await api(`/api/settings/remote/devices/${d.id}`, { method: "DELETE" });
                            await load();
                            return `Revoked ${d.name}`;
                          })
                        }
                      >
                        Revoke
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="card">
        <h3>People signed in from outside now</h3>
        {v.sessions.length === 0 ? (
          <p className="note">Nobody.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Person</th>
                <th>Device</th>
                <th>From address</th>
                <th>Signed in</th>
                <th>Ends</th>
              </tr>
            </thead>
            <tbody>
              {v.sessions.map((x) => (
                <tr key={`${x.email}-${x.signedInAt}`}>
                  <td>{x.email}</td>
                  <td>{x.device ?? "Not an added device"}</td>
                  <td>{x.address ?? ""}</td>
                  <td>{fmtDate(x.signedInAt)}</td>
                  <td>{fmtDate(x.endsAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <div className="row" style={{ gap: 8, marginTop: 12 }}>
          {confirmAll ? (
            <>
              <span className="note">Sign out everyone who is signed in from outside? Office sessions stay.</span>
              <button
                type="button"
                className="btn"
                onClick={() =>
                  run(async () => {
                    const r = await api("/api/settings/remote/sessions", { method: "DELETE" });
                    setConfirmAll(false);
                    await load();
                    return `Signed out ${r.ended} remote session${r.ended === 1 ? "" : "s"}`;
                  })
                }
              >
                Yes, revoke them
              </button>
              <button type="button" className="btn g" onClick={() => setConfirmAll(false)}>
                Cancel
              </button>
            </>
          ) : (
            <button type="button" className="btn g" onClick={() => setConfirmAll(true)}>
              Revoke all remote sessions
            </button>
          )}
        </div>
      </div>
    </>
  );
}
