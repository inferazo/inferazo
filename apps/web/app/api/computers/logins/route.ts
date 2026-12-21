import { assertLoginsHere, listLogins, mapSourceItem, savePassword } from "@/lib/server/computer-logins";
import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** Saved logins of agent computers (on-prem only): the list (site, bot, saved by, expiry; never a secret). */
export const GET = handle(async (req) => {
  const ctx = await requireTenant(req);
  await assertLoginsHere(ctx.tenantId);
  return json(await listLogins(ctx));
});

/**
 * Password vault: an admin saves a username and password for one bot and site; or, with `source` ("bitwarden" or
 * "1password") and `item`, maps the bot's site to an item of the connected password manager.
 */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  const b = await readJson<Record<string, unknown>>(req);
  return json(b.source ? await mapSourceItem(ctx, b) : await savePassword(ctx, b));
});
