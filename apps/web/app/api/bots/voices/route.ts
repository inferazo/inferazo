import { languagesFor } from "@/lib/bot-call";
import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { sttModel } from "@/lib/server/speech-to-text";
import { chatVoices } from "@/lib/server/voice";

export const dynamic = "force-dynamic";

/** Voices a bot's answers can be read in (voice chat on a bot's page), and the languages a call can be spoken in. */
export const GET = handle(async (req) => {
  const v = await chatVoices(await requireTenant(req));
  return json({ ...v, languages: languagesFor(await sttModel()) });
});
