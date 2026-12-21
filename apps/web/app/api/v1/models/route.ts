import { apiAuth, apiHandle, apiModels } from "@/lib/server/public-api";

export const dynamic = "force-dynamic";

/** OpenAI-compatible model list: the models this workspace's chat completions may use. */
export const GET = apiHandle(async (req) => {
  const ctx = await apiAuth(req, "chat");
  const models = await apiModels(ctx);
  return Response.json({
    object: "list",
    data: models.map((id) => ({ id, object: "model", created: 0, owned_by: "inferazo" })),
  });
});
