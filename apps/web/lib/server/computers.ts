import { computers, connectors, gatewayScopes, logActivity, withTenant } from "@inferazo/db";
import { signView, viewKey } from "@inferazo/desk";
import type { ConnectorRecord, DeskSession } from "@inferazo/gateway";
import { and, asc, eq } from "drizzle-orm";
import { ADMIN_ROLES, type TenantContext } from "./context";
import { deskRunner } from "./desk";
import { assertRunsHere, runsHere } from "./features";
import { gatewayHttpError, gw, userPrincipal } from "./gateway";
import { HttpError } from "./http";
import { db } from "./services";

/**
 * Agent computers (S.computers, beta): sandboxed Linux desktops a bot drives through deskctl (infra/desk/deskctl.py), an MCP server inside the desktop.
 * Each computer has a gateway connector (kind "computer") so a bot reaches it only with a granted scope, every
 * action is in the activity log, and confirmed_action (send, submit, book, buy, delete, sign in) always waits for
 * a person. Members see the list and watch screens; admins add, start, stop, take over and remove.
 */
export const BETA_NOTE =
  "Beta. In our test (17 Dec 2026) a bot on one of these desktops with a local open model (Qwen4) finished 10 of 10 tasks on our demo office portal and ignored an instruction planted on a page to trick it. Real sites are harder: use it for simple tasks a person watches.";

const VIEW_MS = 10 * 60_000;
/** A desktop is up: working, idle after a task (a bot computer, Awake), or kept for its files. */
const ONLINE = ["running", "idle", "holding"];
const NAME = /^[A-Za-z0-9][A-Za-z0-9 _-]{0,39}$/;

type Row = typeof computers.$inferSelect;

async function audit(ctx: TenantContext, action: string, id: string, detail: Record<string, unknown> = {}) {
  await withTenant(db(), ctx.tenantId, (tx) =>
    logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action,
      targetType: "computer",
      targetId: id,
      detail,
    }),
  );
  ctx.log.info(action, { target_id: id });
}

const isAdmin = (ctx: TenantContext) => (ADMIN_ROLES as readonly string[]).includes(ctx.role);
function requireAdmin(ctx: TenantContext) {
  if (!isAdmin(ctx)) throw new HttpError(403, "Only workspace admins can do this", "forbidden");
}

async function connectorFor(tenantId: string, computerId: string) {
  const rows = await withTenant(db(), tenantId, (tx) =>
    tx
      .select()
      .from(connectors)
      .where(and(eq(connectors.tenantId, tenantId), eq(connectors.kind, "computer"))),
  );
  return rows.find((r) => r.config.computerId === computerId) ?? null;
}

function publicComputer(r: Row, handle: string | null) {
  return {
    id: r.id,
    name: r.name,
    status: r.status,
    botId: r.botId,
    doing: r.doing,
    lastError: r.lastError,
    network:
      process.env.DESK_NETWORK && process.env.DESK_NETWORK !== "none"
        ? "Only the allowed sites, through the egress proxy"
        : "None",
    connectorHandle: handle,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

export async function listComputers(ctx: TenantContext) {
  const [rows, conns] = await withTenant(db(), ctx.tenantId, async (tx) => [
    await tx.select().from(computers).where(eq(computers.tenantId, ctx.tenantId)).orderBy(asc(computers.createdAt)),
    await tx
      .select()
      .from(connectors)
      .where(and(eq(connectors.tenantId, ctx.tenantId), eq(connectors.kind, "computer"))),
  ]);
  const handle = (id: string) => conns.find((c) => c.config.computerId === id)?.handle ?? null;
  return {
    runsHere: runsHere("computers"),
    runner: runsHere("computers") ? deskRunner().kind : null,
    admin: isAdmin(ctx),
    beta: BETA_NOTE,
    computers: rows.map((r) => publicComputer(r, handle(r.id))),
  };
}

export async function getComputer(ctx: TenantContext, id: string): Promise<Row> {
  const [r] = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select()
      .from(computers)
      .where(and(eq(computers.tenantId, ctx.tenantId), eq(computers.id, id))),
  );
  if (!r) throw new HttpError(404, "Not found");
  return r;
}

export async function computerDetail(ctx: TenantContext, id: string) {
  const r = await getComputer(ctx, id);
  const c = await connectorFor(ctx.tenantId, id);
  return publicComputer(r, c?.handle ?? null);
}

function handleFor(name: string) {
  return `desk_${
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 20) || "computer"
  }`;
}

export async function createComputer(ctx: TenantContext, rawName: unknown) {
  requireAdmin(ctx);
  assertRunsHere("computers");
  const name = String(rawName ?? "").trim();
  if (!NAME.test(name)) throw new HttpError(400, "Name: letters, digits, spaces, - or _, up to 40 characters");
  const id = crypto.randomUUID();
  const connectorId = crypto.randomUUID();
  const handle = handleFor(name);
  await withTenant(db(), ctx.tenantId, async (tx) => {
    const [dupe] = await tx
      .select({ id: computers.id })
      .from(computers)
      .where(and(eq(computers.tenantId, ctx.tenantId), eq(computers.name, name)));
    if (dupe) throw new HttpError(409, "A computer with this name exists");
    const [taken] = await tx
      .select({ id: connectors.id })
      .from(connectors)
      .where(and(eq(connectors.tenantId, ctx.tenantId), eq(connectors.handle, handle)));
    await tx.insert(computers).values({ id, tenantId: ctx.tenantId, name, createdBy: ctx.userId });
    await tx.insert(connectors).values({
      id: connectorId,
      tenantId: ctx.tenantId,
      handle: taken ? `${handle}_${id.slice(0, 4)}` : handle,
      kind: "computer",
      name: `Computer ${name}`,
      config: { computerId: id },
      status: "ready",
      createdBy: ctx.userId,
    });
    // People may look at the screen through the gateway; bots get nothing until an admin grants a scope
    // (Connectors → this computer). confirmed_action always needs a person, whatever the scope.
    await tx.insert(gatewayScopes).values({
      id: crypto.randomUUID(),
      tenantId: ctx.tenantId,
      connectorId,
      principal: "users",
      access: "read",
      tools: ["screenshot"],
      approvalTools: [],
      caps: {},
    });
  });
  await audit(ctx, "computer.add", id, { name });
  return { id };
}

async function setRow(tenantId: string, id: string, v: Partial<Row>) {
  await withTenant(db(), tenantId, (tx) =>
    tx
      .update(computers)
      .set({ ...v, updatedAt: new Date() })
      .where(and(eq(computers.tenantId, tenantId), eq(computers.id, id))),
  );
}

export async function startComputer(ctx: TenantContext, id: string) {
  requireAdmin(ctx);
  assertRunsHere("computers");
  const r = await getComputer(ctx, id);
  if (ONLINE.includes(r.status) && r.containerId && (await deskRunner().running(r.containerId)))
    return computerDetail(ctx, id);
  // A bot's own computer wakes on its home volume, with its sites, as Online-idle (computer-runtime.ts).
  const { botComputerName } = await import("./computer-runtime");
  if (r.botId && r.name === botComputerName(r.botId)) {
    const { wakeBotComputer } = await import("./computer-sessions");
    await wakeBotComputer(ctx, r);
    await audit(ctx, "computer.start", id, { runner: deskRunner().kind, bot: r.botId });
    return computerDetail(ctx, id);
  }
  // A desktop of its own counts against the plan's desktops at once and the server's cap like a bot's (before
  // 18 Dec 2026 these started without a slot).
  const slots = await import("./computer-runtime");
  await slots.takeSlot(ctx.tenantId, id);
  await setRow(ctx.tenantId, id, { status: "starting", lastError: null });
  try {
    const { containerId } = await deskRunner().start({ tenantId: ctx.tenantId, computerId: id, name: r.name });
    await setRow(ctx.tenantId, id, { status: "running", containerId });
  } catch (e) {
    await setRow(ctx.tenantId, id, { status: "error", lastError: (e as Error).message.slice(0, 300) });
    await audit(ctx, "computer.start_failed", id, { error: (e as Error).message.slice(0, 200) });
    // desks_not_isolated (the hosted service without its desk host) keeps its code: the operator's fix differs.
    const code = e instanceof HttpError && e.code === "desks_not_isolated" ? e.code : "start_failed";
    throw new HttpError(503, `The computer did not start: ${(e as Error).message.slice(0, 200)}`, code);
  } finally {
    slots.releaseSlot(ctx.tenantId, id); // recorded (container_id) or never started: the claim ends
  }
  await audit(ctx, "computer.start", id, { runner: deskRunner().kind });
  return computerDetail(ctx, id);
}

export async function stopComputer(ctx: TenantContext, id: string) {
  requireAdmin(ctx);
  assertRunsHere("computers");
  const r = await getComputer(ctx, id);
  if (r.containerId) await deskRunner().stop(r.containerId);
  await setRow(ctx.tenantId, id, { status: "stopped", containerId: null, doing: null });
  await audit(ctx, "computer.stop", id);
  return computerDetail(ctx, id);
}

export async function removeComputer(ctx: TenantContext, id: string) {
  requireAdmin(ctx);
  const r = await getComputer(ctx, id);
  if (r.containerId) await deskRunner().stop(r.containerId);
  const c = await connectorFor(ctx.tenantId, id);
  await withTenant(db(), ctx.tenantId, async (tx) => {
    if (c) await tx.delete(connectors).where(and(eq(connectors.tenantId, ctx.tenantId), eq(connectors.id, c.id)));
    await tx.delete(computers).where(and(eq(computers.tenantId, ctx.tenantId), eq(computers.id, id)));
  });
  await audit(ctx, "computer.remove", id, { name: r.name });
}

async function requireRunning(ctx: TenantContext, id: string) {
  assertRunsHere("computers");
  const r = await getComputer(ctx, id);
  if (!ONLINE.includes(r.status) || !r.containerId)
    throw new HttpError(409, "The computer is not running", "not_running");
  return { ...r, containerId: r.containerId };
}

/**
 * A 10-minute link to the computer's noVNC screen through the desk proxy (packages/desk). View-only for any
 * member; take-over (mouse and keyboard) for admins only. The proxy forces noVNC's view_only from the token.
 */
export async function viewLink(ctx: TenantContext, id: string, interactive: boolean) {
  if (interactive) requireAdmin(ctx);
  const r = await requireRunning(ctx, id);
  // A cloud desktop (docs/cloud-desktops.md): the cloud signs its own live-view link.
  const cloudUrl = await deskRunner().cloudViewLink(r.containerId, interactive);
  if (cloudUrl) {
    await audit(ctx, interactive ? "computer.take_over" : "computer.view", id);
    return { url: cloudUrl, interactive, expiresInSeconds: VIEW_MS / 1000, runner: "cloud" as const };
  }
  const token = signView(
    { t: ctx.tenantId, c: id, k: r.containerId, v: !interactive, e: Date.now() + VIEW_MS },
    viewKey({ DESK_VIEW_SECRET: process.env.DESK_VIEW_SECRET, APP_SECRET: process.env.APP_SECRET }),
  );
  const base = (process.env.DESK_VIEW_BASE ?? "/desk").replace(/\/+$/, "");
  const wsPath = `${base.replace(/^https?:\/\/[^/]+/, "").replace(/^\//, "")}/${token}/websockify`;
  const url = `${base}/${token}/vnc.html?autoconnect=1&resize=scale&reconnect=1&path=${encodeURIComponent(wsPath)}`;
  await audit(ctx, interactive ? "computer.take_over" : "computer.view", id);
  return { url, interactive, expiresInSeconds: VIEW_MS / 1000, runner: deskRunner().kind };
}

/**
 * A 10-minute WebSocket link to the computer's terminal through the desk proxy (`desk-run --shell`: Landlock-confined
 * bash as the desk user). Admins only; the caller checks the session is taken over and the bot's switch is on.
 */
export async function terminalSocketLink(ctx: TenantContext, id: string) {
  requireAdmin(ctx);
  const r = await requireRunning(ctx, id);
  if (r.containerId.startsWith("cloud:"))
    throw new HttpError(403, "The terminal is not available on cloud desktops", "no_terminal");
  const token = signView(
    { t: ctx.tenantId, c: id, k: r.containerId, v: false, s: true, e: Date.now() + VIEW_MS },
    viewKey({ DESK_VIEW_SECRET: process.env.DESK_VIEW_SECRET, APP_SECRET: process.env.APP_SECRET }),
  );
  const base = (process.env.DESK_VIEW_BASE ?? "/desk").replace(/\/+$/, "");
  return { path: `${base}/${token}/terminal`, expiresInSeconds: VIEW_MS / 1000, runner: deskRunner().kind };
}

/** One screenshot through the MCP gateway as the signed-in person (their scope applies; logged as a gateway call). */
export async function observe(ctx: TenantContext, id: string) {
  await requireRunning(ctx, id);
  const c = await connectorFor(ctx.tenantId, id);
  if (!c) throw new HttpError(409, "This computer has no gateway connector");
  try {
    const res = await gw().gateway.callTool(ctx.tenantId, userPrincipal(ctx), `${c.handle}__screenshot`, {});
    const [first, second] = res.content;
    let image: string | null = null;
    try {
      image = second ? (JSON.parse(second.text).image as string) : null;
    } catch {}
    return { text: first?.text ?? "", image };
  } catch (e) {
    gatewayHttpError(e);
  }
}

/** For the gateway's opener: the running desktop of a "computer" connector, looked up in the record's own tenant. */
export async function deskForRecord(record: ConnectorRecord): Promise<DeskSession> {
  if (!runsHere("computers"))
    throw new Error("Agent computers run on the office's own server, not on app.inferazo.com");
  const id = String(record.config.computerId ?? "");
  const [r] = await withTenant(db(), record.tenantId, (tx) =>
    tx
      .select()
      .from(computers)
      .where(and(eq(computers.tenantId, record.tenantId), eq(computers.id, id))),
  );
  if (!r) throw new Error("This computer was removed");
  if (!ONLINE.includes(r.status) || !r.containerId)
    throw new Error(`Computer ${r.name} is not running: start it first`);
  return deskRunner().session(r.containerId);
}
