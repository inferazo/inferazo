import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";
import { acceptTeam, teamMapFor } from "@/lib/server/teams";

/** The team map: departments with their lead and bots (this space). */
export const GET = handle(async (req) => {
  const ctx = await requireTenant(req);
  return json({ ...(await teamMapFor(ctx)), canEdit: ctx.role === "owner" || ctx.role === "admin" });
});

/** Accept a proposed team (admins): creates its new bots in the current space. */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  return json(await acceptTeam(ctx, await readJson<any>(req)), 201);
});
