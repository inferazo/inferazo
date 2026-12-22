import { encryptSecret, loadConfig, modelHost, staysOnNetwork } from "@inferazo/core";
import { modelSources, withTenant } from "@inferazo/db";
import { asc, eq } from "drizzle-orm";
import { audit } from "@/lib/server/admin";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { HttpError, handle, json, readJson } from "@/lib/server/http";
import { saasModels } from "@/lib/server/models";
import { db } from "@/lib/server/services";
import { checkBaseUrl, checkUses, publicSource } from "./shared";

export const dynamic = "force-dynamic";

export const GET = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const cfg = loadConfig();
  if (cfg.mode === "saas") {
    return json({
      mode: "saas",
      builtIn: [
        {
          name: "OpenRouter (hosted)",
          kind: "openrouter",
          baseUrl: cfg.openrouter.baseUrl,
          models: saasModels(),
          routing: { data_collection: "deny", zdr: true },
          note: "Open models only, routed to zero-data-retention providers that do not collect prompts.",
        },
      ],
      sources: [],
    });
  }
  const rows = await withTenant(db(), ctx.tenantId, (tx) =>
    tx.select().from(modelSources).where(eq(modelSources.tenantId, ctx.tenantId)).orderBy(asc(modelSources.createdAt)),
  );
  return json({
    mode: "onprem",
    builtIn: cfg.localModel.baseUrl
      ? [
          {
            name: "This server",
            kind: "local",
            baseUrl: cfg.localModel.baseUrl,
            models: cfg.localModel.model ? [cfg.localModel.model] : [],
            // null: text stays on this server or the office network; otherwise the host it is sent to.
            leavesTo: staysOnNetwork(cfg.localModel.baseUrl) ? null : modelHost(cfg.localModel.baseUrl),
            note: staysOnNetwork(cfg.localModel.baseUrl) ? undefined : "Set by LOCAL_MODEL_URL on this server.",
          },
        ]
      : [],
    sources: rows.map((r) => ({
      ...publicSource(r),
      leavesTo: r.kind === "openrouter" || staysOnNetwork(r.baseUrl) ? null : modelHost(r.baseUrl),
    })),
  });
});

export const POST = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const cfg = loadConfig();
  if (cfg.mode === "saas") throw new HttpError(403, "app.inferazo.com uses its built-in model source");
  const b = await readJson<{
    kind?: string;
    name?: string;
    baseUrl?: string;
    apiKey?: string;
    models?: string[];
    defaultModel?: string;
    allowedUses?: string[];
  }>(req);
  if (b.kind !== "local" && b.kind !== "openrouter") throw new HttpError(400, "Type must be local or openrouter");
  const name = (b.name ?? "").trim().slice(0, 80);
  if (!name) throw new HttpError(400, "Name is required");
  const baseUrl = b.kind === "openrouter" ? checkBaseUrl(b.baseUrl ?? cfg.openrouter.baseUrl) : checkBaseUrl(b.baseUrl);
  if (b.kind === "openrouter" && !b.apiKey) throw new HttpError(400, "OpenRouter needs the office's own API key");
  const models = Array.isArray(b.models) ? b.models.filter((m) => typeof m === "string").slice(0, 50) : [];
  const id = crypto.randomUUID();
  // OpenRouter starts with no allowed uses on-prem: an admin allows it use by use.
  const allowedUses = b.kind === "openrouter" ? checkUses(b.allowedUses) : ["ask"];
  await withTenant(db(), ctx.tenantId, (tx) =>
    tx.insert(modelSources).values({
      id,
      tenantId: ctx.tenantId,
      kind: b.kind as string,
      name,
      baseUrl,
      apiKeyEnc: b.apiKey ? encryptSecret(b.apiKey, cfg.appSecret) : null,
      models,
      defaultModel: b.defaultModel ?? models[0] ?? null,
      allowedUses,
    }),
  );
  await audit(ctx, "admin.model_source_add", "model_source", id, { kind: b.kind, name, baseUrl, allowedUses });
  return json({ id }, 201);
});
