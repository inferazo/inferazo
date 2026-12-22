import { chmodSync, chownSync, existsSync, mkdirSync, statSync, unlinkSync } from "node:fs";
import path from "node:path";
import { viewKey } from "@inferazo/desk";
import { Alerts } from "./alerts.ts";
import { createDeskHostApi, createViewServer } from "./api.ts";
import { mkfsExt4, VmctlLauncher } from "./launcher.ts";
import { VmManager } from "./vms.ts";

/**
 * The desk host (docs/security/desk-isolation.md): systemd unit inferazo-desk-host.service, user izdesk, no Docker,
 * no root, no IP networking at all (every channel is a unix socket). Settings (/etc/inferazo-desk/desk-host.env):
 *   DESK_HOST_SECRET            the web app's request-signing key (also in the web app's env)
 *   DESK_VIEW_SECRET            the live-view token key (also in the web app's env; never APP_SECRET)
 *   DESK_HOST_SOCKET            the API socket, default /var/lib/inferazo-desk/api/api.sock
 *   DESK_VIEW_LISTEN            the screen proxy: a unix socket (default /run/inferazo-desk-view/view.sock, nginx
 *                               routes /desk/ there) or host:port for development
 *   DESK_VMCTL_SOCKET           the root helper, default /run/inferazo-desk-vmctl.sock
 *   DESK_EGRESS_CONTROL_SOCKET  the egress proxy's control socket, default /run/inferazo-desk-egress/control.sock
 *   DESK_HOST_STATE             images and alerts, default /var/lib/inferazo-desk
 *   DESK_HOST_SLOTS (8), DESK_HOST_PER_TENANT (2), DESK_VM_VCPUS (2), DESK_VM_MEMORY_MIB (2560), DESK_BRIDGE_IP
 */
const env = process.env;
const secret = env.DESK_HOST_SECRET ?? "";
if (secret.length < 32) {
  console.error("Set DESK_HOST_SECRET (at least 32 characters)");
  process.exit(1);
}
if (!env.DESK_VIEW_SECRET) {
  console.error("Set DESK_VIEW_SECRET: the desk host never gets APP_SECRET");
  process.exit(1);
}
const state = env.DESK_HOST_STATE ?? "/var/lib/inferazo-desk";
mkdirSync(path.join(state, "log"), { recursive: true });
const alerts = new Alerts(path.join(state, "log", "alerts.jsonl"));
const launcher = new VmctlLauncher(env.DESK_VMCTL_SOCKET ?? "/run/inferazo-desk-vmctl.sock");
// VMs left by a previous run of this process are not in use by anyone: stop them before taking requests.
await launcher.reset().catch((e) => alerts.raise("vm_exit", `could not reset the VMs: ${(e as Error).message}`));
const vms = new VmManager({
  stateDir: state,
  launcher,
  mkfs: mkfsExt4,
  alerts,
  slots: Number(env.DESK_HOST_SLOTS ?? 8),
  // A backstop only: the web app enforces each plan's desktops at once. 4 = MAX_PLAN_DESKTOPS in packages/core/src/plans.ts
  // (the Team plan); at 2 the host refused the third and fourth desktop a Team workspace had paid for.
  perTenant: Number(env.DESK_HOST_PER_TENANT ?? 4),
  vcpus: Number(env.DESK_VM_VCPUS ?? 2),
  memMib: Number(env.DESK_VM_MEMORY_MIB ?? 2560),
  bridgeIp: env.DESK_BRIDGE_IP ?? "10.213.0.1",
});
vms.watch();

const sock = env.DESK_HOST_SOCKET ?? path.join(state, "api", "api.sock");
mkdirSync(path.dirname(sock), { recursive: true });
if (existsSync(sock)) unlinkSync(sock);
const api = createDeskHostApi({
  secret,
  vms,
  alerts,
  egressSocket: env.DESK_EGRESS_CONTROL_SOCKET ?? "/run/inferazo-desk-egress/control.sock",
});
api.listen(sock, () => {
  // The web container reaches it through the group izdesk-api (compose group_add); nobody else may. The socket is made
  // with the process's primary group (izdesk), so give it the api directory's group (izdesk-api, which the unit adds as
  // a supplementary group). Until 21 Dec 2026 it kept izdesk and the web app got EACCES: no bot computer could start.
  chownSync(sock, process.getuid?.() ?? -1, statSync(path.dirname(sock)).gid);
  chmodSync(sock, 0o660);
  console.log(
    JSON.stringify({ tenant_id: "-", service: "desk-host", msg: "listening", socket: sock, ...vms.status() }),
  );
});

const viewAt = env.DESK_VIEW_LISTEN ?? "/run/inferazo-desk-view/view.sock";
const view = createViewServer({
  key: viewKey({ DESK_VIEW_SECRET: env.DESK_VIEW_SECRET }),
  vms,
  frameAncestors: env.DESK_FRAME_ANCESTORS,
});
if (viewAt.startsWith("/")) {
  if (existsSync(viewAt)) unlinkSync(viewAt);
  // nginx (www-data) connects; every request needs a view token the web app signed for that desktop's workspace.
  view.listen(viewAt, () => chmodSync(viewAt, 0o666));
} else {
  const i = viewAt.lastIndexOf(":");
  view.listen(Number(viewAt.slice(i + 1)), viewAt.slice(0, i));
}

for (const sig of ["SIGTERM", "SIGINT"] as const)
  process.on(sig, () => {
    void vms.close().finally(() => process.exit(0));
  });
