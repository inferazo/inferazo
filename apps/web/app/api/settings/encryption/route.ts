import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { encryptionAction, encryptionView } from "@/lib/server/encryption";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** Settings → Encryption: key status and the running key job (admins). */
export const GET = handle(async (req) => json(await encryptionView(await requireTenant(req, ADMIN_ROLES))));

/** {action: encrypt | rotate_kek | rotate_dek | decrypt | own_key | own_key_off, ...} */
export const POST = handle(async (req) =>
  json(await encryptionAction(await requireTenant(req, ADMIN_ROLES), await readJson(req))),
);
