import { decideSignup, signupCard } from "@/lib/server/computer-signup";
import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/**
 * The chat's sign-up card: `GET` what it shows ({site, email, existing, canCreate, saveTo}); `POST {decision: create |
 * signin | skip}` answers it. On create the server makes the password, keeps it in the Vault and fills the form; the
 * password is never in the answer. On-prem only.
 */
export const GET = handle(async (req, { params }: P) =>
  json(await signupCard(await requireTenant(req), (await params).id)),
);

export const POST = handle(async (req, { params }: P) => {
  const b = await readJson<Record<string, unknown>>(req);
  return json(await decideSignup(await requireTenant(req), (await params).id, b));
});
