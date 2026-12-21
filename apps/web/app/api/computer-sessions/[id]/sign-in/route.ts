import { signInCard, signInForPerson } from "@/lib/server/computer-sessions";
import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/**
 * The chat's "Sign in to <site>" secure form: `{site, username, password, save?, autoSubmit?}` is typed into the
 * running computer's sign-in page (never seen by a model, kept in no log); `save` (admins) keeps it as a vault Login
 * for the bot. Answers `{site, state, saved}`. On-prem only.
 */
export const POST = handle(async (req, { params }: P) => {
  const b = await readJson<Record<string, unknown>>(req);
  return json(await signInForPerson(await requireTenant(req), (await params).id, b));
});

/** What the sign-in card may offer: `{available, canSave, saveTo: "bot" | "personal" | null}`. */
export const GET = handle(async (req, { params }: P) =>
  json(await signInCard(await requireTenant(req), (await params).id)),
);
