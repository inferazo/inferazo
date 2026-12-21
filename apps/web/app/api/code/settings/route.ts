import { loadConfig } from "@inferazo/core";
import { withTenant } from "@inferazo/db";
import { codeConfig, modelChoices, resolveCodeTarget, saveCodeConfig } from "@/lib/server/coding/service";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { runsHere } from "@/lib/server/features";
import { handle, json, readJson } from "@/lib/server/http";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";

/** Coding settings. Everyone in the workspace can read them (the task page names the agent and model). */
export const GET = handle(async (req) => {
  const ctx = await requireTenant(req);
  const admin = ctx.role === "owner" || ctx.role === "admin";
  return json(
    await withTenant(db(), ctx.tenantId, async (tx) => {
      const config = await codeConfig(tx, ctx.tenantId);
      let model: { model: string; sourceName: string } | null = null;
      try {
        const t = await resolveCodeTarget(tx, ctx.tenantId, config);
        model = { model: t.model, sourceName: t.sourceName };
      } catch {}
      return {
        mode: loadConfig().mode,
        runsHere: runsHere("code"),
        config,
        model,
        agents: [
          {
            id: "pi",
            name: "pi (MIT)",
            installed: true,
            note: "Our harness test on Qwen4 35B-A3B: 5/5 coding jobs, 12/12 tool cases, 6 s median, about 6x fewer input tokens than Claude Code or opencode.",
          },
          {
            id: "opencode",
            name: "opencode (MIT)",
            installed: false,
            note: "The alternative: also 5/5 and 12/12, about 6x the tokens. Not installed.",
          },
        ],
        models: admin ? await modelChoices(tx, ctx.tenantId) : [],
        mirrorAvailable: !!process.env.CODING_MIRROR_NETWORK,
      };
    }),
  );
});

export const PUT = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  return json({ config: await saveCodeConfig(ctx, await readJson<Record<string, unknown>>(req)) });
});
