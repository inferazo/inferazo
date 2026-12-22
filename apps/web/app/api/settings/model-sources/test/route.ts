import { loadConfig } from "@inferazo/core";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { HttpError, handle, json, readJson } from "@/lib/server/http";
import { checkBaseUrl } from "../shared";

export const dynamic = "force-dynamic";

/** On-prem admins only: list the models an OpenAI-compatible server offers. Not available in SaaS (no outbound probes). */
export const POST = handle(async (req) => {
  await requireTenant(req, ADMIN_ROLES);
  if (loadConfig().mode === "saas") throw new HttpError(403, "Not available on app.inferazo.com");
  const b = await readJson<{ baseUrl?: string; apiKey?: string }>(req);
  const baseUrl = checkBaseUrl(b.baseUrl);
  const t0 = Date.now();
  let res: Response;
  try {
    res = await fetch(`${baseUrl}/models`, {
      headers: b.apiKey ? { authorization: `Bearer ${b.apiKey}` } : {},
      signal: AbortSignal.timeout(5000),
      redirect: "error",
    });
  } catch (e) {
    return json({ ok: false, error: `No answer: ${(e as Error).message}` });
  }
  if (!res.ok) return json({ ok: false, error: `Server answered ${res.status}` });
  const body = (await res.json().catch(() => ({}))) as { data?: { id: string }[] };
  return json({ ok: true, ms: Date.now() - t0, models: (body.data ?? []).map((m) => m.id).slice(0, 500) });
});
