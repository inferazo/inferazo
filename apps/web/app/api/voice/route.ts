import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";
import { type SpeakInput, startClip, voiceOverview } from "@/lib/server/voice";

export const dynamic = "force-dynamic";

export const GET = handle(async (req) => json(await voiceOverview(await requireTenant(req))));

/** {text, voice, model, speed, format: "mp3" | "wav", title?} */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  return json(await startClip(ctx, await readJson<SpeakInput>(req)), 202);
});
