import { withTenant } from "@inferazo/db";
import { modelLabel } from "@/lib/privacy";
import type { TenantContext } from "./context";
import { createRunsHere } from "./create/config";
import { pickableModels } from "./models";
import { listProviders, usable } from "./search-providers";
import { db } from "./services";
import { getSettings } from "./tenants";
import { webSearchState } from "./web-settings";

/** One option of the model picker under Ask and Code (the /api/models answer uses the same label). */
export function pickerOption(o: { id: string; model: string; sourceName: string; local: boolean }) {
  return { id: o.id, label: `${modelLabel(o.model)} (${o.model}) · ${o.sourceName}`, model: o.model, local: o.local };
}

export interface ChatPanelInitial {
  allowGeneral: boolean;
  webAvail: boolean;
  /** Create runs here (the Create API's own check): "Make a carousel from this" is offered under answers. */
  createOn: boolean;
  models: { id: string; label: string }[];
}

/**
 * What the Ask and Code chat screens need before their controls can be drawn (Chat mode, Web, Model), read on the
 * server with the page. Before 18 Dec 2026 the browser fetched /api/me and /api/models after hydration, so the
 * controls appeared seconds after the page and pushed it about. Null if it can't be read: the page then fetches.
 */
export async function chatPanelInitial(ctx: TenantContext, use: "ask" | "code"): Promise<ChatPanelInitial | null> {
  try {
    const [out, providers] = await Promise.all([
      withTenant(db(), ctx.tenantId, async (tx) => {
        const s = await getSettings(tx, ctx.tenantId);
        return { s, models: await pickableModels(tx, ctx.tenantId, s, use) };
      }),
      listProviders(ctx.tenantId),
    ]);
    const web = webSearchState(out.s, providers.filter(usable).length);
    return {
      allowGeneral: out.s.allowGeneralChat === true,
      webAvail: web.allowed === true && web.available === true,
      createOn: createRunsHere(),
      models: out.models.options.map((o) => {
        const { id, label } = pickerOption(o);
        return { id, label };
      }),
    };
  } catch (e) {
    ctx.log.warn("chat panel initial state failed", { error: (e as Error).message });
    return null;
  }
}
