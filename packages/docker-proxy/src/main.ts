/**
 * Entry point: DOCKER_PROXY_LISTEN = a unix socket path (default /run/izdocker/docker.sock, in a volume shared
 * with the worker) or host:port; DOCKER_PROXY_UPSTREAM = the real socket (default /var/run/docker.sock).
 * The policy comes from DOCKER_PROXY_* variables (policy.ts, policyFromEnv).
 */
import { chmodSync, existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { policyFromEnv } from "./policy.ts";
import { createDockerProxy } from "./proxy.ts";

const policy = policyFromEnv();
const upstream = process.env.DOCKER_PROXY_UPSTREAM ?? "/var/run/docker.sock";
const listen = process.env.DOCKER_PROXY_LISTEN ?? "/run/izdocker/docker.sock";
const server = createDockerProxy({ policy, upstream });

if (listen.startsWith("/")) {
  mkdirSync(path.dirname(listen), { recursive: true });
  if (existsSync(listen)) rmSync(listen);
  server.listen(listen, () => {
    // The clients (worker uid 1000, web) share this volume; the socket is the only thing in it.
    chmodSync(listen, 0o666);
    console.log(JSON.stringify({ tenant_id: "-", service: "docker-proxy", msg: "listening", listen, policy }));
  });
} else {
  const [host = "0.0.0.0", port = "2375"] = listen.split(":");
  server.listen(Number(port), host, () =>
    console.log(JSON.stringify({ tenant_id: "-", service: "docker-proxy", msg: "listening", listen, policy })),
  );
}
for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => server.close(() => process.exit(0)));
