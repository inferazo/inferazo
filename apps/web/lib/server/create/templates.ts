import { type Template, templatesForPacks } from "@inferazo/create";
import { packInstalls, withTenant } from "@inferazo/db";
import { eq } from "drizzle-orm";
import { db } from "../services";

/** The built-in templates plus those of the packs switched on in this workspace. */
export async function templatesForTenant(tenantId: string): Promise<Template[]> {
  const ids = await withTenant(db(), tenantId, (tx) =>
    tx.select({ id: packInstalls.packId }).from(packInstalls).where(eq(packInstalls.tenantId, tenantId)),
  );
  return templatesForPacks(ids.map((r) => r.id));
}
