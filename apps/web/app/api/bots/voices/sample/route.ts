import { requireTenant } from "@/lib/server/context";
import { handle } from "@/lib/server/http";
import { voiceSample } from "@/lib/server/voice";

export const dynamic = "force-dynamic";

/** ?voice=<id> — a short sample of that voice (the voice picker's ▶), made once per voice and kept. */
export const GET = handle(async (req) => {
  const ctx = await requireTenant(req);
  const out = await voiceSample(ctx, new URL(req.url).searchParams.get("voice"));
  return new Response(Buffer.from(out.bytes), {
    headers: { "content-type": out.mime, "cache-control": "private, max-age=86400" },
  });
});
