import { requireTenant, SPACE_COOKIE } from "@/lib/server/context";
import { handle, readJson } from "@/lib/server/http";
import { assertCanSwitch } from "@/lib/server/spaces";

export const dynamic = "force-dynamic";

/** Switch the space this browser works in (the sidebar switcher). Only a space the person belongs to. */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  const { spaceId } = await readJson<{ spaceId?: string }>(req);
  const s = await assertCanSwitch(ctx, String(spaceId ?? ""));
  const secure = new URL(req.url).protocol === "https:" ? "; Secure" : "";
  return new Response(JSON.stringify({ ok: true, space: s }), {
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
      "set-cookie": `${SPACE_COOKIE}=${encodeURIComponent(s.id)}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax${secure}`,
    },
  });
});
