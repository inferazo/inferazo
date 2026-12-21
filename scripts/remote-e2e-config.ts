/** Writes the config files for scripts/remote-e2e.sh with the same generators the web app uses. */
import { writeFileSync } from "node:fs";
import path from "node:path";
import { caddyfile, frpcToml, frpsToml } from "../apps/web/lib/remote-access";

const dir = process.argv[2];
if (!dir) throw new Error("usage: remote-e2e-config.ts <dir>");
const i = {
  host: "ai.office.test",
  provider: "frp",
  tls: "internal",
  relayHost: "relay",
  relayPort: 7000,
  relayToken: "e2e-relay-token-0123456789",
  statusPassword: "e2e-status",
} as const;
writeFileSync(path.join(dir, "Caddyfile"), caddyfile(i));
writeFileSync(path.join(dir, "frpc.toml"), frpcToml(i));
writeFileSync(path.join(dir, "frps.toml"), frpsToml(i));
