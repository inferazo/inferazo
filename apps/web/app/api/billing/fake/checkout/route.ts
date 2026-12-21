import { loadConfig } from "@inferazo/core";
import { fakeCheckoutEvents, readFakeToken } from "@/lib/server/billing/fake";
import { WebhookSignatureError } from "@/lib/server/billing/provider";
import { applyBillingEvent, paymentProvider } from "@/lib/server/billing/service";
import { HttpError, handle } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/**
 * The fake provider's "checkout" (BILLING_PROVIDER=fake only: tests and development): pays at once, applies the same
 * events a real webhook would, and goes back to the success page.
 */
export const GET = handle(async (req) => {
  if (loadConfig().mode !== "saas" || paymentProvider()?.name !== "fake") throw new HttpError(404, "Not found");
  let t: Record<string, unknown>;
  try {
    t = readFakeToken(new URL(req.url).searchParams.get("t") ?? "");
  } catch (e) {
    if (e instanceof WebhookSignatureError) throw new HttpError(400, "This checkout link is not valid");
    throw e;
  }
  for (const ev of fakeCheckoutEvents(t)) await applyBillingEvent(ev);
  const back = typeof t.successUrl === "string" ? t.successUrl : "/settings/billing";
  return new Response(null, { status: 303, headers: { location: back } });
});
