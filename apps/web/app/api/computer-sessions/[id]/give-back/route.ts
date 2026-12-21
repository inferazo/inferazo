import { giveBack } from "@/lib/server/computer-sessions";
import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/** Gives the computer back to the bot; `{keepSignedIn: "<site>"}` (on-prem) saves that site's sign-in for the bot. */
export const POST = handle(async (req, { params }: P) => {
  const b = await readJson<{ keepSignedIn?: unknown }>(req).catch(() => ({}));
  return json(await giveBack(await requireTenant(req), (await params).id, b));
});
