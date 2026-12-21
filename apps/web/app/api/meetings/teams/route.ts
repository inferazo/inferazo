import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";
import { startTeamsFetch } from "@/lib/server/teams-graph";

export const dynamic = "force-dynamic";

/**
 * Notes from a Teams meeting through Microsoft Graph (the customer's own Entra app): { url, organiser, title?,
 * consent: true }. Reads the meeting's Teams transcript, or its recording when there is no transcript.
 */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  return json(await startTeamsFetch(ctx, await readJson(req)), 202);
});
