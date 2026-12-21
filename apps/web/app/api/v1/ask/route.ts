import { HttpError, readJson } from "@/lib/server/http";
import { apiAuth, apiHandle, chatCompletion } from "@/lib/server/public-api";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/** Ask the workspace's documents: an answer with numbered citations, or "not in the documents". Nothing is stored. */
export const POST = apiHandle(async (req) => {
  const ctx = await apiAuth(req, "chat");
  const b = await readJson<{ question?: unknown }>(req);
  const q = typeof b?.question === "string" ? b.question.trim() : "";
  if (!q) throw new HttpError(400, "question is required");
  if (q.length > 4000) throw new HttpError(413, "Questions up to 4,000 characters");
  const c = await chatCompletion(ctx, { messages: [{ role: "user", content: q }], use_workspace_documents: true });
  return Response.json({ answer: c.content, citations: c.citations, model: c.model, usage: c.usage });
});
