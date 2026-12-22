import { saasApprovalModels } from "@inferazo/bots/web";
import { loadConfig } from "@inferazo/core";
import { modelSources, tenantSettings, withTenant } from "@inferazo/db";
import { and, eq } from "drizzle-orm";
import { audit } from "@/lib/server/admin";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { HttpError, handle, json, readJson } from "@/lib/server/http";
import { saasModels } from "@/lib/server/models";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";

export const PATCH = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const body = await readJson<{
    logPromptText?: boolean;
    allowGeneralChat?: boolean;
    allowMemory?: boolean;
    allowWebSearch?: boolean;
    botWebSearch?: boolean;
    allowPageLinks?: boolean;
    allowLivePages?: boolean;
    allowAssistantImport?: boolean;
    reportEmailAllow?: string[];
    webSearchUrl?: string | null;
    askModel?: string | null;
    askSourceId?: string | null;
    approvalModel?: string | null;
    approvalSourceId?: string | null;
  }>(req);
  const patch: Partial<typeof tenantSettings.$inferInsert> = {};
  if (typeof body.logPromptText === "boolean") patch.logPromptText = body.logPromptText;
  if (typeof body.allowGeneralChat === "boolean") patch.allowGeneralChat = body.allowGeneralChat;
  if (typeof body.allowMemory === "boolean") patch.allowMemory = body.allowMemory;
  if (typeof body.allowWebSearch === "boolean") patch.allowWebSearch = body.allowWebSearch;
  if (typeof body.botWebSearch === "boolean") patch.botWebSearch = body.botWebSearch;
  if (typeof body.allowPageLinks === "boolean") patch.allowPageLinks = body.allowPageLinks;
  if (typeof body.allowLivePages === "boolean") patch.allowLivePages = body.allowLivePages;
  if (typeof body.allowAssistantImport === "boolean") patch.allowAssistantImport = body.allowAssistantImport;
  if (body.reportEmailAllow !== undefined) {
    if (!Array.isArray(body.reportEmailAllow)) throw new HttpError(400, "A list of addresses or @domains");
    const list = body.reportEmailAllow.map((x) => String(x).trim().toLowerCase()).filter(Boolean);
    const bad = list.find((x) => !/^([^@\s]+@[a-z0-9.-]+\.[a-z]{2,}|@[a-z0-9.-]+\.[a-z]{2,})$/.test(x));
    if (bad) throw new HttpError(400, `Not an address or @domain: ${bad}`);
    patch.reportEmailAllow = [...new Set(list)].slice(0, 100);
  }
  if (body.webSearchUrl !== undefined) {
    if (loadConfig().mode === "saas") throw new HttpError(400, "app.inferazo.com uses its hosted search service");
    const u = body.webSearchUrl === null ? "" : String(body.webSearchUrl).trim();
    if (u && !/^https?:\/\/[^\s]+$/i.test(u))
      throw new HttpError(400, "Give the search service's address (http:// or https://)");
    patch.webSearchUrl = u || null;
  }
  const mode = loadConfig().mode;
  if (body.askModel !== undefined) {
    if (mode === "saas" && body.askModel !== null && !saasModels().includes(body.askModel)) {
      throw new HttpError(400, "That model is not offered on app.inferazo.com");
    }
    patch.askModel = body.askModel;
  }
  if (body.askSourceId !== undefined) {
    if (mode === "saas") throw new HttpError(400, "app.inferazo.com uses its hosted model source");
    if (body.askSourceId !== null) {
      const [src] = await withTenant(db(), ctx.tenantId, (tx) =>
        tx
          .select()
          .from(modelSources)
          .where(and(eq(modelSources.tenantId, ctx.tenantId), eq(modelSources.id, body.askSourceId as string))),
      );
      if (!src) throw new HttpError(404, "Not found");
    }
    patch.askSourceId = body.askSourceId;
  }
  if (body.approvalModel !== undefined) {
    if (
      mode === "saas" &&
      body.approvalModel !== null &&
      !saasApprovalModels(loadConfig()).includes(body.approvalModel)
    )
      throw new HttpError(400, "That model is not offered on app.inferazo.com");
    patch.approvalModel = body.approvalModel === null ? null : String(body.approvalModel).slice(0, 200);
  }
  if (body.approvalSourceId !== undefined) {
    if (mode === "saas") throw new HttpError(400, "app.inferazo.com uses its hosted model source");
    if (body.approvalSourceId !== null) {
      const [src] = await withTenant(db(), ctx.tenantId, (tx) =>
        tx
          .select()
          .from(modelSources)
          .where(and(eq(modelSources.tenantId, ctx.tenantId), eq(modelSources.id, body.approvalSourceId as string))),
      );
      if (!src) throw new HttpError(404, "Not found");
      if (src.kind === "openrouter" && !src.allowedUses.includes("approvals"))
        throw new HttpError(400, "Allow this OpenRouter source for Approval reviews first");
    }
    patch.approvalSourceId = body.approvalSourceId;
    if (body.approvalModel === undefined) patch.approvalModel = null;
  }
  if (Object.keys(patch).length === 0) throw new HttpError(400, "Nothing to change");
  await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .update(tenantSettings)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(tenantSettings.tenantId, ctx.tenantId)),
  );
  await audit(ctx, "admin.settings_change", "tenant", ctx.tenantId, patch as Record<string, unknown>);
  return json({ ok: true });
});
