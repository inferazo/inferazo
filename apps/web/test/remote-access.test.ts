import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  caddyfile,
  FRP_VERSION,
  frpcToml,
  frpsToml,
  MODES,
  PROVIDERS,
  publicAddressProblem,
  relayCommands,
  type TunnelInputs,
} from "../lib/remote-access";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const i: TunnelInputs = {
  host: "ai.firm.example",
  provider: "frp",
  tls: "acme",
  relayHost: "relay.firm.example",
  relayPort: 7000,
  relayToken: "tok-123",
  statusPassword: "status-456",
};

describe("remote access: what each mode exposes", () => {
  it("has the three modes, Off first, and only Away from home lets anything in from outside", () => {
    expect(MODES.map((m) => m.title)).toEqual(["Off", "Same network only", "Away from home"]);
    for (const m of MODES) expect(m.exposes.length).toBeGreaterThanOrEqual(3);
    expect(MODES[0]!.exposes.join(" ")).toMatch(/From outside the office: nothing/);
    expect(MODES[1]!.exposes.join(" ")).toMatch(/From outside the office: nothing/);
    expect(MODES[2]!.exposes.join(" ")).toMatch(/No port is opened in the office firewall/);
  });

  it("says who can read the traffic for every way to connect; Cloudflare is labelled as not self-hosted", () => {
    const cf = PROVIDERS.find((p) => p.provider === "cloudflare")!;
    expect(cf.selfHosted).toBe(false);
    expect(cf.title).toMatch(/not self-hosted/);
    expect(cf.sees).toMatch(/Cloudflare can read everything/);
    expect(cf.licence).toMatch(/proprietary/);
    const frp = PROVIDERS.find((p) => p.provider === "frp")!;
    expect(frp.selfHosted).toBe(true);
    expect(frp.sees).toMatch(/TLS ends on this server/);
    expect(PROVIDERS[0]!.provider).toBe("frp");
  });
});

describe("remote access: config files", () => {
  it("the tunnel connects out to the relay and carries 443 and 80 to the remote entry with the outside address", () => {
    const t = frpcToml(i);
    expect(t).toContain('serverAddr = "relay.firm.example"');
    expect(t).toContain("serverPort = 7000");
    expect(t).toContain('auth.token = "tok-123"');
    expect(t).toContain("transport.tls.enable = true");
    expect(t.match(/localIP = "remote-ingress"/g)).toHaveLength(2);
    expect(t).toContain("remotePort = 443");
    expect(t).toContain("remotePort = 80");
    expect(t.match(/proxyProtocolVersion = "v2"/g)).toHaveLength(2);
    expect(t).toContain('webServer.password = "status-456"');
  });

  it("a value cannot break out of its quotes", () => {
    const t = frpcToml({ ...i, relayToken: 'a"\nserverAddr = "evil' });
    expect(t).toContain('auth.token = "a\\"serverAddr = \\"evil"');
    expect(t.match(/^serverAddr/gm)).toHaveLength(1);
  });

  it("the relay accepts only this server's token and only ports 80 and 443", () => {
    const t = frpsToml(i);
    expect(t).toContain("bindPort = 7000");
    expect(t).toContain('auth.token = "tok-123"');
    expect(t).toContain("allowPorts = [{ single = 80 }, { single = 443 }]");
    expect(relayCommands(i)).toContain(`fatedier/frps:${FRP_VERSION}`);
    expect(relayCommands(i)).toMatch(/Nothing is opened at the office/);
  });

  it("the remote entry ends TLS for the app's host and marks every request; the secret is not in the file", () => {
    const c = caddyfile(i);
    expect(c).toContain("ai.firm.example {");
    expect(c).toContain("header_up X-Inferazo-Remote {$REMOTE_INGRESS_SECRET}");
    expect(c).toContain("proxy_protocol");
    expect(c).not.toContain("tls internal");
    expect(caddyfile({ ...i, tls: "internal" })).toContain("tls internal");
  });

  it("a VPN needs no PROXY protocol; Cloudflare gets a plain listener on the compose network only", () => {
    expect(caddyfile({ ...i, provider: "vpn" })).not.toContain("proxy_protocol");
    const cf = caddyfile({ ...i, provider: "cloudflare" });
    expect(cf).toContain(":8080 {");
    expect(cf).not.toContain("ai.firm.example {");
    expect(cf).toContain("header_up X-Inferazo-Remote {$REMOTE_INGRESS_SECRET}");
  });

  it("the compose file runs the same images and the frp version the page tells the admin to use", () => {
    const compose = readFileSync(path.join(root, "infra/docker-compose.onprem.yml"), "utf8");
    expect(compose).toContain(`image: fatedier/frpc:${FRP_VERSION}`);
    expect(compose).toMatch(/remote-ingress:\n\s+profiles: \["remote", "remote-vpn", "remote-cloudflare"\]/);
    expect(compose).toMatch(/remote-cloudflared:\n\s+profiles: \["remote-cloudflare"\]/);
    expect(compose).toContain("REMOTE_INGRESS_SECRET: ${REMOTE_INGRESS_SECRET:-}");
    const e2e = readFileSync(path.join(root, "infra/remote/e2e.compose.yml"), "utf8");
    expect(e2e).toContain(`fatedier/frps:${FRP_VERSION}`);
  });
});

describe("remote access: can the app's address be used from outside?", () => {
  it("needs https and a name under a real domain", () => {
    expect(publicAddressProblem("https://ai.firm.example.com")).toBeNull();
    expect(publicAddressProblem("http://ai.firm.com")).toMatch(/https/);
    expect(publicAddressProblem("https://ai.office.local")).toMatch(/only works inside the office/);
    expect(publicAddressProblem("https://inferazo")).toMatch(/only works inside the office/);
    expect(publicAddressProblem("https://192.168.1.20")).toMatch(/IP address/);
    expect(publicAddressProblem("https://localhost:3000")).toMatch(/IP address or localhost/);
    expect(publicAddressProblem("nonsense")).toMatch(/not a valid address/);
  });
});
