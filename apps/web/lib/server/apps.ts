/**
 * The Apps catalog page's server side: connected accounts grouped by app (several accounts per app), which bots may
 * use each account (bots.scopes[handle], kept in step with the gateway by syncBot), and each app's own approval mode
 * (connectors.approval_mode, read by the broker; packages/bots/src/approval-rules.ts holds the modes).
 */
import { APPROVAL_MODE_LABELS, getBot, isApprovalMode, modeRefusal } from "@inferazo/bots/web";
import { loadConfig } from "@inferazo/core";
import { bots, connectors, type Tx, tenantSettings, withTenant } from "@inferazo/db";
import { kindAllowed } from "@inferazo/gateway";
import { and, asc, eq } from "drizzle-orm";
import { APP_CARDS, cardFor } from "@/lib/apps-catalog";
import { appDataLabel } from "@/lib/privacy";
import { audit } from "./admin";
import { syncBot } from "./bots";
import type { TenantContext } from "./context";
import { HttpError } from "./http";
import { db } from "./services";

type BotScope = "read" | "read_write";
export type BotAccess = "none" | "read" | "read_write";
const ACCESS: BotAccess[] = ["none", "read", "read_write"];

/**
 * Can this card be connected in this mode? An app whose every connector kind is off here (on Inferazo Cloud: apps run
 * as separate programs with the office's keys) shows "On your own server" in the catalog instead of a Connect button.
 */
export function cardAvailability(
  c: { how: string; kinds: string[] },
  mode: "saas" | "onprem",
  env: Record<string, string | undefined> = process.env,
): { available: boolean; offReason: string | null } {
  if (c.how === "planned" || c.how === "chat" || c.kinds.length === 0) return { available: true, offReason: null };
  let reason: string | null = null;
  for (const k of c.kinds) {
    const r = kindAllowed(k.startsWith("external:") ? "external" : k, mode, env);
    if (r.ok) return { available: true, offReason: null };
    reason ??= r.reason;
  }
  return { available: false, offReason: reason };
}

export async function appsOverview(ctx: TenantContext) {
  const mode = loadConfig().mode;
  const out = await withTenant(db(), ctx.tenantId, async (tx) => {
    const rows = await tx
      .select()
      .from(connectors)
      .where(eq(connectors.tenantId, ctx.tenantId))
      .orderBy(asc(connectors.createdAt));
    const bs = await tx
      .select({ id: bots.id, name: bots.name, scopes: bots.scopes })
      .from(bots)
      .where(eq(bots.tenantId, ctx.tenantId))
      .orderBy(asc(bots.name));
    const [ws] = await tx
      .select({ mode: tenantSettings.approvalMode })
      .from(tenantSettings)
      .where(eq(tenantSettings.tenantId, ctx.tenantId));
    return { rows, bs, workspaceMode: ws?.mode ?? "ask" };
  });
  const accounts = out.rows
    .filter((r) => r.kind !== "computer")
    .map((r) => {
      const card = cardFor(r);
      return {
        id: r.id,
        handle: r.handle,
        name: r.name,
        kind: r.kind,
        cardId: card?.id ?? (r.kind === "custom_mcp" ? "custom" : "other"),
        status: r.status,
        lastError: r.lastError,
        approvalMode: r.approvalMode,
        bots: out.bs
          .filter((b) => (b.scopes as Record<string, string>)[r.handle])
          .map((b) => ({ id: b.id, name: b.name, access: (b.scopes as Record<string, string>)[r.handle] })),
      };
    });
  return {
    mode,
    workspaceMode: out.workspaceMode,
    modes: Object.entries(APPROVAL_MODE_LABELS).map(([id, l]) => ({
      id,
      ...l,
      available: modeRefusal(id, mode) === null,
    })),
    cards: APP_CARDS.map((c) => ({
      ...c,
      dataLabel: appDataLabel(mode, c.name, c.external),
      ...cardAvailability(c, mode),
    })),
    accounts,
    bots: out.bs.map((b) => ({ id: b.id, name: b.name })),
  };
}

async function connectorRow(tx: Tx, tenantId: string, id: string) {
  const [r] = await tx
    .select()
    .from(connectors)
    .where(and(eq(connectors.tenantId, tenantId), eq(connectors.id, id)));
  if (!r) throw new HttpError(404, "No such app");
  return r;
}

/** This app's own approval mode, or null to follow each bot's (and the workspace's). Admins. */
export async function setAppApprovalMode(ctx: TenantContext, id: string, raw: unknown) {
  const mode = raw === null || raw === "" || raw === undefined ? null : raw;
  if (mode !== null) {
    if (!isApprovalMode(mode)) throw new HttpError(400, "Choose Ask every time, Auto-review or Never ask");
    const why = modeRefusal(mode, loadConfig().mode);
    if (why) throw new HttpError(400, why, "invalid");
  }
  const r = await withTenant(db(), ctx.tenantId, async (tx) => {
    const r = await connectorRow(tx, ctx.tenantId, id);
    await tx
      .update(connectors)
      .set({ approvalMode: mode as string | null, updatedAt: new Date() })
      .where(and(eq(connectors.tenantId, ctx.tenantId), eq(connectors.id, id)));
    return r;
  });
  await audit(ctx, "app.approval_mode", "connector", id, { name: r.name, mode: mode ?? "default" });
  return { approvalMode: mode };
}

/** Whether one bot may use this account: none, read, or read and write (its approvals still apply). Admins. */
export async function setAppBotAccess(ctx: TenantContext, id: string, botId: unknown, access: unknown) {
  if (typeof botId !== "string" || !botId) throw new HttpError(400, "botId is required");
  if (!ACCESS.includes(access as BotAccess)) throw new HttpError(400, "access: none, read or read_write");
  const { r, bot } = await withTenant(db(), ctx.tenantId, async (tx) => {
    const r = await connectorRow(tx, ctx.tenantId, id);
    const bot = await getBot(tx, ctx.tenantId, botId);
    if (!bot) throw new HttpError(404, "No such bot");
    const scopes = { ...(bot.scopes as Record<string, BotScope>) };
    if (access === "none") delete scopes[r.handle];
    else scopes[r.handle] = access as BotScope;
    await tx
      .update(bots)
      .set({ scopes, updatedAt: new Date() })
      .where(and(eq(bots.tenantId, ctx.tenantId), eq(bots.id, botId)));
    return { r, bot: { ...bot, scopes } };
  });
  await syncBot(ctx.tenantId, bot, ctx.userId);
  await audit(ctx, "app.bot_access", "connector", id, { name: r.name, botId, botName: bot.name, access });
  return { access };
}
