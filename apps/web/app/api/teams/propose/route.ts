import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";
import { proposeTeam } from "@/lib/server/teams";

/** Goal -> team: a proposal for an admin to edit and accept. Nothing is created here. */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const { goal } = await readJson<{ goal?: string }>(req);
  return json({ proposal: await proposeTeam(ctx, String(goal ?? "")) });
});
