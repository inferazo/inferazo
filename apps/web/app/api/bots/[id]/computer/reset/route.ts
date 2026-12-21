import { assertId } from "@/lib/server/bots";
import { resetComputer } from "@/lib/server/computer-runtime";
import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/** Reset computer: restores the newest snapshot of the bot computer's home (admins; 409 while a task runs). */
export const POST = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const { id } = await params;
  assertId(id);
  return json(await resetComputer(ctx, id));
});
