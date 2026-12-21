import { saasApprovalModels } from "@inferazo/bots/web";
import { loadConfig } from "@inferazo/core";
import { withTenant } from "@inferazo/db";
import { planSummary } from "@/lib/server/billing/service";
import { requireTenant } from "@/lib/server/context";
import { createRunsHere } from "@/lib/server/create/config";
import { handle, json } from "@/lib/server/http";
import { saasModels } from "@/lib/server/models";
import { listProviders, usable } from "@/lib/server/search-providers";
import { db } from "@/lib/server/services";
import { getSettings } from "@/lib/server/tenants";
import { webSearchState } from "@/lib/server/web-settings";

export const dynamic = "force-dynamic";

export const GET = handle(async (req) => {
  const ctx = await requireTenant(req);
  const s = await withTenant(db(), ctx.tenantId, (tx) => getSettings(tx, ctx.tenantId));
  const cfg = loadConfig();
  const searchServices = (await listProviders(ctx.tenantId)).filter(usable).length;
  return json({
    mode: cfg.mode,
    user: { id: ctx.userId, email: ctx.email, name: ctx.name },
    tenant: { id: ctx.tenantId, name: ctx.tenantName },
    role: ctx.role,
    plan: s.plan,
    trialEndsAt: s.trialEndsAt,
    ...planSummary(s),
    spend: { capUsd: s.spendCapUsd, spentUsd: s.spentUsd },
    logPromptText: s.logPromptText,
    allowGeneralChat: s.allowGeneralChat,
    allowMemory: s.allowMemory,
    allowWebSearch: s.allowWebSearch,
    botWebSearch: s.botWebSearch,
    allowPageLinks: s.allowPageLinks,
    allowLivePages: s.allowLivePages,
    allowAssistantImport: s.allowAssistantImport,
    reportEmailAllow: ctx.role === "member" ? [] : s.reportEmailAllow,
    webSearch: webSearchState(s, searchServices),
    webSearchUrl: cfg.mode === "onprem" ? s.webSearchUrl : null,
    // Create runs on this install (the same check the Create API uses): off in the trial unless CREATE_IN_SAAS=1.
    createAvailable: createRunsHere(),
    askModel: s.askModel,
    askSourceId: s.askSourceId,
    saasModels: cfg.mode === "saas" ? saasModels() : [],
    approvalMode: s.approvalMode,
    approvalModel: s.approvalModel,
    approvalSourceId: s.approvalSourceId,
    approvalModels: cfg.mode === "saas" ? saasApprovalModels(cfg) : [],
  });
});
