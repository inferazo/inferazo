import { checkTeamsRequest, connectionById, handleTeamsActivity, type TeamsActivity } from "@/lib/server/chat";
import { HttpError, handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/**
 * The Azure Bot's messaging endpoint for one connection. Every request carries a Bot Framework JWT, checked against
 * Microsoft's published keys: audience = the bot's App ID, issuer, expiry, the service URL it names, and the key's
 * endorsement for the channel.
 */
export const POST = handle(async (req, { params }: P) => {
  const { id } = await params;
  const c = await connectionById(id, "teams");
  if (!c) throw new HttpError(404, "No such connection");
  const body = await req.text();
  if (body.length > 256 * 1024) throw new HttpError(413, "Too big");
  let a: TeamsActivity;
  try {
    a = JSON.parse(body);
  } catch {
    throw new HttpError(400, "Not JSON");
  }
  const bad = await checkTeamsRequest(c, req, a);
  if (bad) throw new HttpError(401, "Not signed by the Bot Framework");
  return json(await handleTeamsActivity(c, a));
});
