import { chatManifest } from "@/lib/server/chat";
import { requireTenant } from "@/lib/server/context";
import { handle } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/** Download the Slack manifest or the Teams app package for this connection (admins). */
export const GET = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const { id } = await params;
  const m = await chatManifest(ctx, id);
  return new Response(m.kind === "zip" ? Buffer.from(m.body) : m.body, {
    headers: {
      "content-type": m.kind === "zip" ? "application/zip" : "application/json",
      "content-disposition": `attachment; filename="${m.name}"`,
      "cache-control": "no-store",
    },
  });
});
