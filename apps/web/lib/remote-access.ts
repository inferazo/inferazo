/**
 * Remote access (Settings → Remote access): what each mode exposes, in words, and the config files of the optional
 * `remote` compose profile (the remote entry = Caddy, the tunnel = frpc, the relay on the office's VPS = frps).
 * Pure functions: the page, the API and the tests all read the same text. docs/remote-access.md explains the setup.
 */

export type RemoteMode = "off" | "lan" | "away";
export type RemoteProvider = "frp" | "vpn" | "cloudflare";

export interface ModeInfo {
  mode: RemoteMode;
  title: string;
  summary: string;
  /** Who can reach the app, and what leaves the building. */
  exposes: string[];
}

export const MODES: ModeInfo[] = [
  {
    mode: "off",
    title: "Off",
    summary: "The app answers only at its office address, as it was installed.",
    exposes: [
      "Reachable from: computers on the office network.",
      "From outside the office: nothing. A request that arrives through the remote entry is refused.",
      "No device links or QR codes.",
    ],
  },
  {
    mode: "lan",
    title: "Same network only",
    summary: "Phones and laptops on the office network (Wi-Fi) can be added with a link or QR code.",
    exposes: [
      "Reachable from: computers and phones on the office network.",
      "From outside the office: nothing. A request that arrives through the remote entry is refused.",
      "Device links and QR codes open the office address, so they only work in the office.",
    ],
  },
  {
    mode: "away",
    title: "Away from home",
    summary: "People can use the app and the phone web app from anywhere, through a tunnel your office controls.",
    exposes: [
      "Reachable from: the office network, and from outside through the remote entry on this server.",
      "No port is opened in the office firewall: this server connects out to the relay or VPN.",
      "Sign-ins from outside follow the rules below (passkey or SSO, added devices, shorter sessions) and are logged.",
    ],
  },
];

export interface ProviderInfo {
  provider: RemoteProvider;
  title: string;
  licence: string;
  selfHosted: boolean;
  /** Who can read the traffic on the way. */
  sees: string;
  profile: string;
}

export const PROVIDERS: ProviderInfo[] = [
  {
    provider: "frp",
    title: "Relay on your own VPS (frp)",
    licence: "frp: Apache-2.0. Caddy: Apache-2.0.",
    selfHosted: true,
    sees: "The relay forwards encrypted bytes only. TLS ends on this server, so neither the VPS provider nor Inferazo (the company) can read anything. The VPS sees the addresses that connect and how much they send.",
    profile: "remote",
  },
  {
    provider: "vpn",
    title: "A VPN your office already runs (WireGuard, Headscale, NetBird)",
    licence: "Your VPN's own licence. Caddy: Apache-2.0.",
    selfHosted: true,
    sees: "Traffic stays inside your VPN and TLS ends on this server. Devices are added and removed in your VPN as well as here.",
    profile: "remote-vpn",
  },
  {
    provider: "cloudflare",
    title: "Cloudflare Tunnel (not self-hosted)",
    licence: "cloudflared: Apache-2.0. The Cloudflare network is a proprietary service of Cloudflare, Inc.",
    selfHosted: false,
    sees: "TLS ends at Cloudflare: Cloudflare can read everything that passes (pages, questions, answers, files). Choose this only if your office accepts that.",
    profile: "remote-cloudflare",
  },
];

export const FRP_VERSION = "v0.72.1";

export interface TunnelInputs {
  /** The host name people use (the host of APP_URL). */
  host: string;
  provider: RemoteProvider;
  tls: "acme" | "internal";
  relayHost: string;
  relayPort: number;
  /** Shared by frpc (this server) and frps (the relay). */
  relayToken: string;
  /** Password of frpc's local status page, read by the health check. */
  statusPassword: string;
}

const q = (s: string) => `"${s.replace(/[\\"]/g, "\\$&").replace(/[\r\n]/g, "")}"`;

/** frpc.toml for this server: it connects out to the relay and carries ports 443 and 80 to the remote entry. */
export function frpcToml(i: TunnelInputs): string {
  const proxy = (name: string, port: number) =>
    [
      "[[proxies]]",
      `name = ${q(name)}`,
      'type = "tcp"',
      'localIP = "remote-ingress"',
      `localPort = ${port}`,
      `remotePort = ${port}`,
      // The remote entry learns the outside address from the PROXY protocol header (for the log and rate limits).
      'transport.proxyProtocolVersion = "v2"',
      "",
    ].join("\n");
  return [
    "# Written by Inferazo (Settings → Remote access). Do not edit: it is rewritten on every save.",
    `serverAddr = ${q(i.relayHost)}`,
    `serverPort = ${i.relayPort}`,
    'auth.method = "token"',
    `auth.token = ${q(i.relayToken)}`,
    "transport.tls.enable = true",
    "loginFailExit = false",
    'webServer.addr = "0.0.0.0"',
    "webServer.port = 7400",
    'webServer.user = "inferazo"',
    `webServer.password = ${q(i.statusPassword)}`,
    "",
    proxy("inferazo-https", 443),
    proxy("inferazo-http", 80),
  ].join("\n");
}

/** frps.toml for the relay on the office's VPS: accepts this server only (token) and only ports 80 and 443. */
export function frpsToml(i: Pick<TunnelInputs, "relayPort" | "relayToken">): string {
  return [
    "# Inferazo relay (frp server). It forwards encrypted bytes to your office server and cannot read them.",
    `bindPort = ${i.relayPort}`,
    'auth.method = "token"',
    `auth.token = ${q(i.relayToken)}`,
    "allowPorts = [{ single = 80 }, { single = 443 }]",
    "transport.tls.force = true",
    "",
  ].join("\n");
}

/** The two commands the admin runs on the VPS. */
export function relayCommands(i: Pick<TunnelInputs, "relayPort">): string {
  return [
    "# 1. Save the text above as /opt/inferazo-relay/frps.toml on the VPS, then:",
    `docker run -d --name inferazo-relay --restart unless-stopped --network host \\`,
    `  -v /opt/inferazo-relay/frps.toml:/etc/frp/frps.toml:ro fatedier/frps:${FRP_VERSION} -c /etc/frp/frps.toml`,
    `# 2. Open TCP ports 80, 443 and ${i.relayPort} in the VPS firewall. Nothing is opened at the office.`,
  ].join("\n");
}

/**
 * The remote entry's Caddyfile: TLS ends here (on the office server), every request gets the secret header that
 * marks it as "from outside" and the outside address in X-Forwarded-For. {$REMOTE_INGRESS_SECRET} and
 * {$REMOTE_UPSTREAM} are read by Caddy from its own environment, so the secret is never written to this file.
 */
export function caddyfile(i: Pick<TunnelInputs, "host" | "provider" | "tls">): string {
  const proxy = [
    "\treverse_proxy {$REMOTE_UPSTREAM:web:3000} {",
    "\t\theader_up X-Inferazo-Remote {$REMOTE_INGRESS_SECRET}",
    "\t}",
  ];
  const lines = ["# Written by Inferazo (Settings → Remote access). Do not edit: it is rewritten on every save.", "{"];
  if (i.provider === "frp") {
    // The tunnel puts the outside address in a PROXY protocol header; accept it only from the compose network.
    lines.push(
      "\tservers {",
      "\t\tlistener_wrappers {",
      "\t\t\tproxy_protocol {",
      "\t\t\t\ttimeout 5s",
      "\t\t\t\tallow 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16",
      "\t\t\t}",
      "\t\t\ttls",
      "\t\t}",
      "\t}",
    );
  }
  if (i.provider === "cloudflare") {
    // cloudflared (same compose network) passes the visitor's address on; trust it for X-Forwarded-For only.
    lines.push("\tservers :8080 {", "\t\ttrusted_proxies static private_ranges", "\t}");
  }
  lines.push("}", "");
  if (i.provider === "cloudflare") {
    lines.push(":8080 {", ...proxy, "}", "");
  } else {
    lines.push(`${i.host} {`);
    if (i.tls === "internal") lines.push("\ttls internal");
    lines.push(...proxy, "}", "");
  }
  return lines.join("\n");
}

/** Why APP_URL cannot be used from outside (null = it can). Passkeys, SSO and email links are tied to this address. */
export function publicAddressProblem(appUrl: string): string | null {
  let u: URL;
  try {
    u = new URL(appUrl);
  } catch {
    return "APP_URL is not a valid address.";
  }
  const h = u.hostname;
  if (u.protocol !== "https:") return `The app's address (${appUrl}) must start with https:// to be used from outside.`;
  if (h === "localhost" || /^[\d.]+$/.test(h) || h.includes(":"))
    return `The app's address (${h}) is an IP address or localhost. Give the server a name (for example ai.yourfirm.com) and set APP_URL to it.`;
  if (!h.includes(".") || /\.(local|lan|internal|home|corp|test|example|invalid)$/.test(h))
    return `The app's address (${h}) is a name that only works inside the office. Use a name under a domain your office owns (for example ai.yourfirm.com) and set APP_URL to it.`;
  return null;
}
