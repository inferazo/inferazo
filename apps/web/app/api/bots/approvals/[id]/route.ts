import { DraftEditError, decideApproval, ROUTINES_TOOLS, SKILLS_SAVE } from "@inferazo/bots/web";
import { botApprovals, botRuns, withTenant } from "@inferazo/db";
import { and, eq } from "drizzle-orm";
import { assertId, isAdmin } from "@/lib/server/bots";
import { requireTenant } from "@/lib/server/context";
import { HttpError, handle, json, notFound, readJson } from "@/lib/server/http";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";
const ROUTINE_CREATE_TOOL = ROUTINES_TOOLS[1]!.name;

/**
 * Approve or reject a paused action. A draft card's Send may carry the person's edits ({decision: "approve", edits:
 * {subject: "..."}}): the action then runs with their version (drafts.ts checks which fields may change). Admins can decide any; a member only the actions of runs they
 * started (their own @mention or "run once"). The worker then carries it out and resumes the bot.
 */
export const POST = handle(async (req, { params }: { params: Promise<{ id: string }> }) => {
  const ctx = await requireTenant(req);
  const { id } = await params;
  assertId(id);
  const { decision: d, edits } = await readJson<{ decision?: string; edits?: Record<string, unknown> }>(req);
  // Send and Discard on a draft card are approve and reject.
  const decision = d === "send" ? "approve" : d === "discard" ? "reject" : d;
  if (decision !== "approve" && decision !== "reject") throw new HttpError(400, "decision must be approve or reject");
  if (edits !== undefined && (typeof edits !== "object" || edits === null || Array.isArray(edits)))
    throw new HttpError(400, "edits must be an object of field: text");
  const out = await withTenant(db(), ctx.tenantId, async (tx) => {
    const [a] = await tx
      .select({ status: botApprovals.status, createdBy: botRuns.createdBy, tool: botApprovals.tool })
      .from(botApprovals)
      .innerJoin(botRuns, and(eq(botRuns.tenantId, botApprovals.tenantId), eq(botRuns.id, botApprovals.runId)))
      .where(and(eq(botApprovals.tenantId, ctx.tenantId), eq(botApprovals.id, id)));
    if (!a) throw notFound();
    if (!isAdmin(ctx) && a.createdBy !== ctx.userId)
      throw new HttpError(403, "Only admins, or the person who asked the bot, can decide this");
    // A new routine makes a bot work on its own from then on: only admins may approve one (the asker may say no).
    if (!isAdmin(ctx) && decision === "approve" && a.tool === ROUTINE_CREATE_TOOL)
      throw new HttpError(403, "Only admins can approve a new routine", "admin_only");
    // A new skill changes how the bot works for everyone who uses it: the same rule.
    if (!isAdmin(ctx) && decision === "approve" && a.tool === SKILLS_SAVE)
      throw new HttpError(403, "Only admins can accept a new skill for a bot", "admin_only");
    if (a.status !== "pending") throw new HttpError(409, `Already ${a.status}`, "decided");
    try {
      return await decideApproval(tx, ctx.tenantId, id, decision, { id: ctx.userId, email: ctx.email }, edits);
    } catch (e) {
      if (e instanceof DraftEditError) throw new HttpError(400, e.message, "invalid_edit");
      throw e;
    }
  });
  if (!out) throw new HttpError(409, "Already decided", "decided");
  return json({ approval: { id: out.id, status: out.status, edited: out.editedArgs !== null } });
});
