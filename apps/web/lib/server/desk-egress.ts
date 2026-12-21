import { HostDeskRunner, hostLinkFromEnv } from "./desk-host-client";

/**
 * The desk egress proxy's control API (packages/desk/src/egress.ts): per-desktop site policy, demo events,
 * robots.txt, Inferazo Connect routes. With the desk host (DESK_HOST_SOCKET) the egress proxy runs on the host next
 * to the microVMs and its control socket is reached through the desk host's signed API; otherwise directly at
 * DESK_EGRESS_URL (containers on the compose network). Both need DESK_EGRESS_TOKEN. Answers null when neither is set.
 */
export async function deskEgress(method: string, path: string, body?: unknown): Promise<any> {
  const token = process.env.DESK_EGRESS_TOKEN;
  if (!token) return null;
  const host = hostLinkFromEnv();
  if (host) return new HostDeskRunner(host).egress(method, path, body, token);
  const base = process.env.DESK_EGRESS_URL;
  if (!base) return null;
  const r = await fetch(`${base.replace(/\/+$/, "")}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
  if (!r.ok) throw new Error(`desk egress ${method} ${path}: ${r.status}`);
  return r.json();
}

/** Whether an egress proxy is set up for this server's desktops. */
export function deskEgressConfigured(): boolean {
  return !!process.env.DESK_EGRESS_TOKEN && !!(process.env.DESK_HOST_SOCKET || process.env.DESK_EGRESS_URL);
}
