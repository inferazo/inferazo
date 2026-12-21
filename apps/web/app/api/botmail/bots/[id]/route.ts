import { giveAddress, removeAddress, updateAddress } from "@/lib/server/botmail";
import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

const body = (req: Request) => readJson<Record<string, unknown>>(req).catch(() => ({}));

/** Give a bot its email address (admin); optional `localPart`, the name before @ ("tessa"). */
export const POST = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  return json({ address: await giveAddress(ctx, (await params).id, await body(req)) }, 201);
});

/** Change the address or its sending rules: localPart, dailyCap, perRecipientCap, newRecipients, enabled, resume. */
export const PATCH = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  return json({ address: await updateAddress(ctx, (await params).id, await readJson<Record<string, unknown>>(req)) });
});

export const DELETE = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  await removeAddress(ctx, (await params).id);
  return json({ ok: true });
});
