/**
 * The safety catch for bot computers on the hosted service (docs/security/desk-isolation.md).
 *
 * Inferazo Cloud shares its server with other production sites. A desktop runs a browser on pages anyone can
 * write, so a browser exploit is the expected attack, not a rare one. In a plain runc container the next step out
 * is one Linux kernel bug away from the whole server. So in saas mode, when computers or cloud desktops are on, a
 * desktop starts only:
 *   - in a microVM on the desk host (DESK_HOST_SOCKET set: apps/desk-host, Firecracker + jailer), or
 *   - in a container under gVisor (DESK_RUNTIME=runsc: the user-space kernel; the fallback), or
 *   - in a plain container when the operator set DESKS_UNSAFE_RUNC=1, which is logged loudly at every start.
 * Otherwise the start is refused with a message. On your own server (onprem) the rule does not apply: there the
 * desktops belong to the people who run the server.
 */
export type DeskIsolation = "vm" | "gvisor" | "runc" | "fake";

export interface DeskSafety {
  isolation: DeskIsolation;
  /** null = allowed; otherwise why a desktop may not start here. */
  refused: string | null;
  /** The operator overrode the rule (DESKS_UNSAFE_RUNC=1): every start is logged as critical. */
  unsafeOverride: boolean;
}

export function deskSafety(env: Record<string, string | undefined> = process.env): DeskSafety {
  const isolation: DeskIsolation =
    env.COMPUTERS_RUNNER === "fake"
      ? "fake"
      : env.DESK_HOST_SOCKET
        ? "vm"
        : env.DESK_RUNTIME === "runsc"
          ? "gvisor"
          : "runc";
  const saas = env.INFERAZO_MODE === "saas";
  const desksOn = env.COMPUTERS_IN_SAAS === "1" || env.CLOUD_DESKS !== "0";
  if (!saas || !desksOn || isolation !== "runc") return { isolation, refused: null, unsafeOverride: false };
  if (env.DESKS_UNSAFE_RUNC === "1") return { isolation, refused: null, unsafeOverride: true };
  return {
    isolation,
    refused:
      "Bot computers are switched off on this server until they run isolated: set up the desk host (microVMs) or gVisor. See docs/security/desk-isolation.md.",
    unsafeOverride: false,
  };
}

/** Loud, on purpose: one line per desktop started in a plain container on the hosted service. */
export function logUnsafeStart(tenantId: string, computerId: string) {
  console.error(
    JSON.stringify({
      tenant_id: tenantId,
      level: "critical",
      msg: "DESKS_UNSAFE_RUNC=1: a bot computer started in a plain runc container on the shared server. A browser exploit plus one kernel bug reaches every site on this machine. Set up the desk host (docs/security/desk-isolation.md) and remove DESKS_UNSAFE_RUNC.",
      computer_id: computerId,
    }),
  );
}

/**
 * Who may read the desk host's alerts: on your own server every owner and admin; on the hosted service only the
 * operators named in DESK_ALERT_ADMINS (comma-separated emails) see every alert, and a workspace's owners and admins
 * see the alerts about their own workspace's desktops.
 */
export function deskAlertScope(
  ctx: { tenantId: string; role: string; email?: string | null },
  env: Record<string, string | undefined> = process.env,
): "all" | "tenant" | null {
  const admin = ctx.role === "owner" || ctx.role === "admin";
  if (!admin) return null;
  if (env.INFERAZO_MODE !== "saas") return "all";
  const ops = (env.DESK_ALERT_ADMINS ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return ctx.email && ops.includes(ctx.email.toLowerCase()) ? "all" : "tenant";
}
