import { saveSource } from "@/lib/server/computer-logins";
import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/**
 * Password managers for agent computers (on-prem only, admins): connect the workspace's Bitwarden / Vaultwarden
 * (server address, personal API key, master password) or 1Password Connect (address, token). Listed (never a secret)
 * with GET /api/computers/logins; removed with DELETE /api/computers/logins/{id}.
 */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  return json(await saveSource(ctx, await readJson<Record<string, unknown>>(req)));
});
