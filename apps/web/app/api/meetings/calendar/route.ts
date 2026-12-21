import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { scanCalendar } from "@/lib/server/meetings";

export const dynamic = "force-dynamic";

/** Check the chosen calendar now for meetings marked "Inferazo notes" (it is also checked every minute). */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  return json(await scanCalendar(ctx));
});
