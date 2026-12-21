import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";
import { pushStatus, subscribe, unsubscribe } from "@/lib/server/push";

export const dynamic = "force-dynamic";

/** This person's phone notifications: the server's public push key and whether this device is on. */
export const GET = handle(async (req) => {
  const ctx = await requireTenant(req);
  return json(await pushStatus(ctx, new URL(req.url).searchParams.get("endpoint")));
});

/** Turn notifications on for this device (a PushSubscription as JSON). */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  await subscribe(ctx, await readJson(req), req.headers.get("user-agent"));
  return json({ ok: true }, 201);
});

/** Turn them off for this device (?endpoint=) or for all of this person's devices. */
export const DELETE = handle(async (req) => {
  const ctx = await requireTenant(req);
  await unsubscribe(ctx, new URL(req.url).searchParams.get("endpoint"));
  return json({ ok: true });
});
