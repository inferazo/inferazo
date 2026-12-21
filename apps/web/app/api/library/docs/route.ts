import { requireTenant } from "@/lib/server/context";
import { createDoc, listDocs } from "@/lib/server/docs";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** Docs this person can read (theirs, and every workspace doc), newest first. */
export const GET = handle(async (req) => json({ docs: await listDocs(await requireTenant(req)) }));

/** A new doc: { title?, body?, visibility?: "private" | "workspace" }. Starts private. */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  return json({ doc: await createDoc(ctx, await req.json().catch(() => ({}))) }, 201);
});
