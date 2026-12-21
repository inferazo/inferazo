import { WebhookSignatureError } from "@/lib/server/billing/provider";
import { receiveWebhook } from "@/lib/server/billing/service";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ provider: string }> };

/**
 * The payment provider's webhook (Kelviq: /api/billing/webhook/kelviq). The raw body is checked against the signature
 * before anything is read; a bad or missing signature is 401 (not retried). Each event is applied once (a replay
 * answers 200 "duplicate"); an error while applying is 500 so the provider retries.
 */
export const POST = handle(async (req, { params }: P) => {
  const { provider } = await params;
  const raw = await req.text();
  try {
    return json({ received: await receiveWebhook(provider, raw, req.headers) });
  } catch (e) {
    if (e instanceof WebhookSignatureError) return json({ error: "Bad signature" }, 401);
    throw e;
  }
});
