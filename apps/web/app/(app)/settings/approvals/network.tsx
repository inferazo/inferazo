"use client";
import { useCallback, useEffect, useState } from "react";
import { api } from "@/lib/client";
import { type DesktopInfo, desktop, desktopConnectText } from "@/lib/desktop";
import { askConfirm, askText, showToast } from "@/lib/in-page-dialog";

/**
 * Settings › Permissions › Network (Grok Bot's "Route Bot's traffic through this computer"), per person: the switch
 * with the routed-connections count, my connected computers (Inferazo Connect; Online now / last seen, rename,
 * remove), "Connect this computer" (a one-time command), and my Allowed local addresses. Server side:
 * apps/web/lib/server/connect.ts; docs/guides/own-connection.md.
 */
interface Device {
  id: string;
  name: string;
  status: "pending" | "active";
  platform: string | null;
  online: boolean;
  routed: number;
  lastSeenAt: string | null;
}
interface View {
  available: boolean;
  mode: "saas" | "onprem";
  route: boolean;
  local: string[];
  routed: number;
  devices: Device[];
}

const ago = (iso: string | null) => {
  if (!iso) return "never";
  const m = Math.round((Date.now() - new Date(iso).getTime()) / 60_000);
  if (m < 2) return "just now";
  if (m < 60) return `${m} minutes ago`;
  if (m < 48 * 60) return `${Math.round(m / 60)} hours ago`;
  return new Date(iso).toLocaleDateString();
};

export function NetworkSettings() {
  const [v, setV] = useState<View | null>(null);
  const [err, setErr] = useState("");
  const [pairing, setPairing] = useState<{ command: string; expiresAt: string } | null>(null);
  const [local, setLocal] = useState("");
  const load = useCallback(async () => {
    const x = await api<View>("/api/settings/network");
    // an older server without this section answers something else: then the section stays hidden
    if (!x || !Array.isArray(x.devices)) throw new Error("");
    setV(x);
    return x;
  }, []);
  useEffect(() => {
    load()
      .then((x) => setLocal(x.local.join("\n")))
      .catch((e) => setErr(e.message));
  }, [load]);
  // While a code waits to be used, or a computer is online, keep the status and the count fresh.
  const live = !!pairing || !!v?.devices.some((d) => d.online);
  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => {
      load()
        .then((x) => {
          if (pairing && x.devices.some((d) => d.status === "active" && d.online)) setPairing(null);
        })
        .catch(() => {});
    }, 4000);
    return () => clearInterval(t);
  }, [live, load, pairing]);

  async function run(fn: () => Promise<unknown>, done?: string) {
    setErr("");
    try {
      await fn();
      await load();
      if (done) showToast(done);
    } catch (e) {
      setErr((e as Error).message);
    }
  }

  if (!v) return err.trim() ? <p className="err">{err}</p> : null;
  const online = v.devices.filter((d) => d.online);
  return (
    <section aria-labelledby="network-h">
      <h2 id="network-h">Network</h2>
      {!v.available && (
        <p className="note">Bots' computers are not set up on this server, so there is no traffic to route yet.</p>
      )}
      {err && <p className="err">{err}</p>}
      <div className="card">
        <label className="row" style={{ justifyContent: "space-between", alignItems: "center" }}>
          <span>
            <strong>Route Bot's traffic through this computer</strong>
            <span className="note" style={{ display: "block" }}>
              {online.length
                ? `${v.routed} connection${v.routed === 1 ? "" : "s"} routed this session`
                : v.route
                  ? "No computer of yours is online, so bots browse from the server until one connects."
                  : "Websites see your own internet address instead of a datacenter's: fewer blocks and checks."}
            </span>
          </span>
          <input
            type="checkbox"
            role="switch"
            name="route"
            aria-checked={v.route}
            checked={v.route}
            disabled={!v.available}
            onChange={(e) =>
              run(() => api("/api/settings/network", { method: "PATCH", json: { route: e.target.checked } }))
            }
          />
        </label>
        <p className="note">
          Only your own tasks go through your computers, and every rule still applies first (sites the computer may
          open, rate limits, send caps). Your computer only connects out; nothing on it is opened to the internet.
        </p>
      </div>

      <DesktopCard available={v.available} onChange={() => load().catch(() => {})} />

      <div className="card">
        <div className="row" style={{ justifyContent: "space-between" }}>
          <h3 style={{ margin: 0 }}>Devices</h3>
          <button
            type="button"
            className="btn"
            disabled={!v.available}
            onClick={() =>
              run(async () => {
                const r = await api<{ command: string; expiresAt: string }>("/api/settings/network/devices", {
                  method: "POST",
                  json: {},
                });
                setPairing(r);
              })
            }
          >
            Connect this computer
          </button>
        </div>
        {pairing && (
          <div data-testid="pairing">
            <p className="note">
              Install Inferazo Connect on the computer (see{" "}
              <a href="/help/guides/own-connection" target="_blank" rel="noreferrer">
                Use your own internet connection
              </a>
              ), then run this there. The code works once, until {new Date(pairing.expiresAt).toLocaleTimeString()}.
            </p>
            <pre style={{ whiteSpace: "pre-wrap", wordBreak: "break-all" }}>{pairing.command}</pre>
            <div className="row">
              <button
                type="button"
                className="btn g"
                onClick={() =>
                  navigator.clipboard.writeText(pairing.command).then(
                    () => showToast("Copied"),
                    () => showToast("Select the command and copy it"),
                  )
                }
              >
                Copy
              </button>
              <button type="button" className="btn g" onClick={() => setPairing(null)}>
                Done
              </button>
            </div>
          </div>
        )}
        {v.devices.length === 0 && !pairing && <p className="note">No computers connected yet.</p>}
        <ul style={{ listStyle: "none", padding: 0, margin: 0 }}>
          {v.devices.map((d) => (
            <li key={d.id} className="row" style={{ justifyContent: "space-between", padding: "6px 0" }}>
              <span>
                <strong>{d.name}</strong>
                {d.platform && <span className="note"> · {d.platform}</span>}
                <span className="note" style={{ display: "block" }}>
                  {d.status === "pending"
                    ? "Waiting for the code to be used"
                    : d.online
                      ? `Online now · ${d.routed} connections routed`
                      : `Last seen ${ago(d.lastSeenAt)}`}
                </span>
              </span>
              <span className="row">
                {d.status === "active" && (
                  <button
                    type="button"
                    className="btn g"
                    onClick={async () => {
                      const name = await askText({
                        message: "Name this computer",
                        value: d.name,
                        confirmLabel: "Save",
                      });
                      if (name?.trim())
                        await run(() =>
                          api(`/api/settings/network/devices/${d.id}`, { method: "PATCH", json: { name } }),
                        );
                    }}
                  >
                    Rename
                  </button>
                )}
                <button
                  type="button"
                  className="btn g"
                  onClick={async () => {
                    const ok = await askConfirm({
                      message: `Remove ${d.name}? Bots stop browsing through it at once, and it has to be connected again to come back.`,
                      confirmLabel: "Remove",
                      danger: true,
                    });
                    if (ok)
                      await run(
                        () => api(`/api/settings/network/devices/${d.id}`, { method: "DELETE" }),
                        "Computer removed",
                      );
                  }}
                >
                  Remove
                </button>
              </span>
            </li>
          ))}
        </ul>
      </div>

      <div className="card">
        <label htmlFor="local-addresses">
          <h3 style={{ margin: 0 }}>Allowed local addresses</h3>
        </label>
        <p className="note">
          Addresses on your own network that bots may open through your connected computer, one per line: nas.local,
          192.168.1.20:8080, or a range with its port, 192.168.1.0/24:8080. A bot asks you every time it opens one,
          whatever the review mode. Everything else on your network stays out of reach.
        </p>
        <textarea
          id="local-addresses"
          name="local"
          rows={4}
          value={local}
          placeholder="nas.local:5000"
          onChange={(e) => setLocal(e.target.value)}
        />
        <div className="row" style={{ marginTop: 8 }}>
          <button
            type="button"
            className="btn"
            onClick={() =>
              run(async () => {
                const r = await api<View>("/api/settings/network", { method: "PATCH", json: { local } });
                setLocal(r.local.join("\n"));
              }, "Local addresses saved")
            }
          >
            Save addresses
          </button>
        </div>
      </div>
    </section>
  );
}

/**
 * Only inside the Inferazo desktop app (lib/desktop.ts): this desktop's own state, a one-click "Connect this desktop
 * app" (no terminal: the page makes the code and hands it to the app), and This computer, whose switch lives in the
 * app's own Desktop Settings so a web page can never turn it on.
 */
export function DesktopCard({ available, onChange }: { available: boolean; onChange: () => void }) {
  const [info, setInfo] = useState<DesktopInfo | null>(null);
  const [err, setErr] = useState("");
  const d = desktop();
  const refresh = useCallback(async () => {
    const x = desktop();
    if (x) setInfo(await x.status());
  }, []);
  useEffect(() => {
    if (!d) return;
    refresh().catch(() => {});
    const t = setInterval(() => refresh().catch(() => {}), 4000);
    return () => clearInterval(t);
  }, [d, refresh]);
  if (!d || !info) return null;
  return (
    <div className="card" data-testid="desktop-card">
      <h3 style={{ margin: 0 }}>This desktop app</h3>
      {err && <p className="err">{err}</p>}
      <p className="note">
        Inferazo desktop {info.version} · {desktopConnectText(info)}
      </p>
      {!info.paired && (
        <button
          type="button"
          className="btn"
          disabled={!available}
          onClick={async () => {
            setErr("");
            try {
              const r = await api<{ code: string }>("/api/settings/network/devices", { method: "POST", json: {} });
              setInfo(await d.pair(r.code));
              onChange();
              showToast("This desktop app is connected");
            } catch (e) {
              setErr((e as Error).message);
            }
          }}
        >
          Connect this desktop app
        </button>
      )}
      <div className="row" style={{ justifyContent: "space-between", marginTop: 8 }}>
        <span>
          <strong>This computer: open files and run tasks here</strong>
          <span className="note" style={{ display: "block" }}>
            {info.this_computer
              ? "On: a bot may ask to read a file you choose or run one command, and asks you every time."
              : "Off. Switch it on in the app's Desktop Settings; each request still asks you first."}
          </span>
        </span>
        <button type="button" className="btn g" onClick={() => d.openSettings().catch(() => {})}>
          Desktop Settings…
        </button>
      </div>
    </div>
  );
}
