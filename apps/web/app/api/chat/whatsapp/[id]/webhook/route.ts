import { checkWhatsAppRequest, connectionById, handleWhatsApp, whatsappVerify } from "@/lib/server/chat";
import { HttpError, handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/** Meta's webhook verification: hub.verify_token must be the verify token the admin entered here. */
export const GET = handle(async (req, { params }: P) => {
  const { id } = await params;
  const c = await connectionById(id, "whatsapp");
  if (!c) throw new HttpError(404, "No such connection");
  const challenge = whatsappVerify(c, new URL(req.url).searchParams);
  if (challenge === null) throw new HttpError(403, "Wrong verify token");
  return new Response(challenge, { headers: { "content-type": "text/plain" } });
});

/**
 * WhatsApp Cloud API webhook (messages field). Signed by Meta with the app secret (X-Hub-Signature-256); anything
 * unsigned is refused. Meta retries, so the same message id is taken once.
 */
export const POST = handle(async (req, { params }: P) => {
  const { id } = await params;
  const c = await connectionById(id, "whatsapp");
  if (!c) throw new HttpError(404, "No such connection");
  const body = await req.text();
  if (body.length > 512 * 1024) throw new HttpError(413, "Too big");
  if (!checkWhatsAppRequest(c, req, body)) throw new HttpError(401, "Bad signature");
  let b: unknown;
  try {
    b = JSON.parse(body);
  } catch {
    throw new HttpError(400, "Not JSON");
  }
  return json({ results: await handleWhatsApp(c, b as Parameters<typeof handleWhatsApp>[1]) });
});
