import { requireTenant } from "@/lib/server/context";
import { saveCreateSettings } from "@/lib/server/create/service";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** Admins: {concurrency?: 1..max (renders at once), narration?: boolean, pictures?: boolean}. */
export const PUT = handle(async (req) => json(await saveCreateSettings(await requireTenant(req), await readJson(req))));
