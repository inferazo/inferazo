import { createComputer, listComputers } from "@/lib/server/computers";
import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

export const GET = handle(async (req) => json(await listComputers(await requireTenant(req))));

export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  const b = await readJson<{ name?: unknown }>(req);
  return json(await createComputer(ctx, b.name), 201);
});
