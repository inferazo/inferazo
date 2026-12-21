import { requireTenant } from "@/lib/server/context";
import { saveBrand } from "@/lib/server/create/service";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** Admins: {colors: [hex, hex], font, logoAssetId?} (the logo is a picture uploaded with /api/create/assets). */
export const PUT = handle(async (req) => json(await saveBrand(await requireTenant(req), await readJson(req))));
