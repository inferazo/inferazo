import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";
import { createSpace, listSpaces, mySpaces } from "@/lib/server/spaces";

export const dynamic = "force-dynamic";

/** The switcher (mine + current) and the Spaces page (every space this person may see). */
export const GET = handle(async (req) => {
  const ctx = await requireTenant(req);
  const admin = ctx.role === "owner" || ctx.role === "admin";
  return json({
    current: ctx.spaceId ?? null,
    mine: await mySpaces(ctx),
    all: await listSpaces(ctx),
    canCreateTeam: admin,
  });
});

export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  return json(await createSpace(ctx, await readJson(req)), 201);
});
