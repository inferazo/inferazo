import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { listLive, liveTranscriptOn, startLive } from "@/lib/server/scribe-live";

export const dynamic = "force-dynamic";

/** Scribe "Record now": this person's recordings still open (a lost tab can be finished from what arrived). */
export const GET = handle(async (req) => {
  const ctx = await requireTenant(req);
  return json({ sessions: await listLive(ctx), liveTranscript: liveTranscriptOn() });
});

/** Start a recording that is sent in pieces while it records. Body: { title?, template?, mime, consent: true }. */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  const body = await req.json().catch(() => ({}));
  return json({ session: await startLive(ctx, body) }, 201);
});
