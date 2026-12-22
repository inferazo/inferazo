import { loadConfig } from "@inferazo/core";
import { tenantSettings, withTenant } from "@inferazo/db";
import { eq } from "drizzle-orm";
import { modelLabel } from "@/lib/privacy";
import { audit } from "@/lib/server/admin";
import { hardwareChecks, MODEL_OPTIONS, recommend } from "@/lib/server/appliance/setup";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { getFeature, setFeature } from "@/lib/server/features";
import { detectHardware } from "@/lib/server/hardware";
import { HttpError, handle, json, readJson } from "@/lib/server/http";
import { saasModels } from "@/lib/server/models";
import { db } from "@/lib/server/services";
import { getSettings } from "@/lib/server/tenants";

/** What the setup page says about the trial's extra models (OPENROUTER_EXTRA_MODELS). */
const TRIAL_MODEL_NOTES: Record<string, { name: string; evidence: string }> = {
  "mistralai/mistral-5-nano": {
    name: "Mistral 5 Nano",
    evidence:
      "Not yet run through our office-task tests. The cheapest model here ($0.042 in, $0.12 out per million tokens) with a 1M-token context. Open weights under Mistral's own licence, not an OSI licence.",
  },
};

export const dynamic = "force-dynamic";

interface SetupState {
  step?: number;
  peopleAtOnce?: number;
  longestDocPages?: number;
  model?: string;
  completedAt?: string;
}

export const GET = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const mode = loadConfig().mode;
  const [state, settings] = await withTenant(db(), ctx.tenantId, async (tx) => [
    (await getFeature<Record<string, unknown>>(tx, ctx.tenantId, "setup")).config as SetupState,
    await getSettings(tx, ctx.tenantId),
  ]);
  const people = state.peopleAtOnce ?? 8;
  if (mode === "saas") {
    const c = loadConfig().openrouter;
    return json({
      mode,
      state: { step: 1, peopleAtOnce: people, ...state },
      hardware: null,
      checks: [],
      models: saasModels().map((m) => ({
        id: m,
        name:
          m === c.defaultModel
            ? "Qwen4 35B-A3B (default)"
            : m === c.altModel
              ? "Gemma 4 26B-A4B"
              : (TRIAL_MODEL_NOTES[m]?.name ?? modelLabel(m)),
        evidence:
          m === c.defaultModel
            ? "Scored 90.6 out of 100 on our office-task tests and followed none of the hidden instructions planted in test documents."
            : m === c.altModel
              ? "Scored 91.0 out of 100 on our office-task tests and read invoice fields best in our test (99.2 out of 100)."
              : (TRIAL_MODEL_NOTES[m]?.evidence ?? "Not yet run through our office-task tests."),
        fits: true,
        recommended: m === (settings.askModel ?? c.defaultModel),
        why: "served by zero-data-retention providers through OpenRouter",
        reason:
          m === c.defaultModel
            ? "Recommended because it ignored every hidden instruction in our attack test, which matters when it reads documents from outside the office. Gemma 4 scores 0.4 higher on average, a difference within the tests' noise."
            : undefined,
      })),
      current: settings.askModel ?? c.defaultModel,
    });
  }
  const hw = await detectHardware();
  return json({
    mode,
    state: { step: 1, peopleAtOnce: people, ...state },
    hardware: hw,
    checks: hardwareChecks(hw),
    models: recommend(hw, people).map((f) => ({
      ...f.option,
      fits: f.fits,
      recommended: f.recommended,
      why: f.why,
      reason: f.reason,
    })),
    current: state.model ?? null,
    localModel: loadConfig().localModel.model ?? null,
  });
});

/** { step?, peopleAtOnce?, longestDocPages?, model?, done? } */
export const PATCH = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const mode = loadConfig().mode;
  const b = await readJson<{
    step?: unknown;
    peopleAtOnce?: unknown;
    longestDocPages?: unknown;
    model?: unknown;
    done?: unknown;
  }>(req);
  const patch: SetupState = {};
  const int = (v: unknown, lo: number, hi: number, name: string) => {
    if (!Number.isInteger(v) || (v as number) < lo || (v as number) > hi)
      throw new HttpError(400, `${name} must be ${lo}-${hi}`);
    return v as number;
  };
  if (b.step !== undefined) patch.step = int(b.step, 1, 4, "step");
  if (b.peopleAtOnce !== undefined) patch.peopleAtOnce = int(b.peopleAtOnce, 1, 500, "peopleAtOnce");
  if (b.longestDocPages !== undefined) patch.longestDocPages = int(b.longestDocPages, 1, 5000, "longestDocPages");
  if (b.done === true) patch.completedAt = new Date().toISOString();
  if (b.model !== undefined) {
    if (typeof b.model !== "string") throw new HttpError(400, "model must be a string");
    if (mode === "saas") {
      if (!saasModels().includes(b.model)) throw new HttpError(400, "That model is not offered on app.inferazo.com");
      await withTenant(db(), ctx.tenantId, (tx) =>
        tx
          .update(tenantSettings)
          .set({ askModel: b.model as string, updatedAt: new Date() })
          .where(eq(tenantSettings.tenantId, ctx.tenantId)),
      );
    } else {
      if (!MODEL_OPTIONS.some((o) => o.id === b.model)) throw new HttpError(400, "Unknown model option");
      // Ask uses this server's model (the installer loads the chosen file on the runner).
      await withTenant(db(), ctx.tenantId, (tx) =>
        tx
          .update(tenantSettings)
          .set({ askSourceId: null, updatedAt: new Date() })
          .where(eq(tenantSettings.tenantId, ctx.tenantId)),
      );
    }
    patch.model = b.model;
  }
  if (Object.keys(patch).length === 0) throw new HttpError(400, "Nothing to change");
  await withTenant(db(), ctx.tenantId, (tx) =>
    setFeature(tx, ctx.tenantId, "setup", patch as Record<string, unknown>, ctx.userId),
  );
  await audit(ctx, "admin.setup", "setup", ctx.tenantId, patch as Record<string, unknown>);
  return json({ ok: true });
});
