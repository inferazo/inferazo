import { requireTenant } from "@/lib/server/context";
import { listQuestions, type SaveInput, saveQuestion } from "@/lib/server/data";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export const GET = handle(async (req) => {
  const ctx = await requireTenant(req);
  return json({ questions: await listQuestions(ctx) });
});

/** Save a question as a page: {sourceId, question, sql, title?, schedule?, timezone?}; a schedule makes it a routine report. */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  return json(await saveQuestion(ctx, await readJson<SaveInput>(req)), 201);
});
