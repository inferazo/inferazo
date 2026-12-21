import { removeLogin } from "@/lib/server/computer-logins";
import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/** Removes a saved session or password (admins, on-prem). */
export const DELETE = handle(async (req, { params }: P) =>
  json(await removeLogin(await requireTenant(req), (await params).id)),
);
