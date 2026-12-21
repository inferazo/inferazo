import { HttpError, readJson } from "@/lib/server/http";
import {
  apiAuth,
  apiHandle,
  type CompletionBody,
  chatCompletion,
  completionJson,
  completionStream,
  validateCompletion,
} from "@/lib/server/public-api";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/** OpenAI-compatible chat completions (stream or not); use_workspace_documents adds retrieval and citations. */
export const POST = apiHandle(async (req) => {
  const ctx = await apiAuth(req, "chat");
  const b = await readJson<CompletionBody>(req);
  if (typeof b !== "object" || b === null) throw new HttpError(400, "Send a JSON body");
  await validateCompletion(ctx, b);
  if (b.stream === true) return completionStream(ctx, b);
  return Response.json(completionJson(await chatCompletion(ctx, b)), { headers: { "cache-control": "no-store" } });
});
