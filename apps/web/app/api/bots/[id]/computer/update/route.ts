import { assertId } from "@/lib/server/bots";
import { updateComputer } from "@/lib/server/computer-runtime";
import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/** Update computer: installed apps are removed from the home, files and logins stay; the next task gets the current image. */
export const POST = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const { id } = await params;
  assertId(id);
  return json(await updateComputer(ctx, id));
});
