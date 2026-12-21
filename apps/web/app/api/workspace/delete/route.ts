import { requestDeletion, undoDeletion } from "@/lib/server/billing/account";
import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** Owner only: delete the workspace in 30 days ({confirm: "<workspace name>"}); DELETE undoes it before then. */
export const POST = handle(async (req) => json(await requestDeletion(await requireTenant(req), await readJson(req))));
export const DELETE = handle(async (req) => json(await undoDeletion(await requireTenant(req))));
