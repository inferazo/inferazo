import { requireTenant } from "@/lib/server/context";
import { HttpError, handle, json, readJson } from "@/lib/server/http";
import { type GenerateInput, mediaOverview, startGeneration } from "@/lib/server/media";

export const dynamic = "force-dynamic";

export const GET = handle(async (req) => json(await mediaOverview(await requireTenant(req))));

/** JSON {kind, prompt, model, size, n, sourceId?}, or multipart with the same fields and a picture to edit ("file"). */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  let b: GenerateInput;
  if ((req.headers.get("content-type") ?? "").includes("multipart/form-data")) {
    const fd = await req.formData().catch(() => {
      throw new HttpError(400, "Bad form");
    });
    const f = fd.get("file");
    b = {
      kind: String(fd.get("kind") ?? "") as GenerateInput["kind"],
      prompt: String(fd.get("prompt") ?? ""),
      model: String(fd.get("model") ?? ""),
      size: String(fd.get("size") ?? ""),
      n: Number(fd.get("n") ?? 1),
      upload: f instanceof File ? f : undefined,
    };
  } else {
    const j = await readJson<Record<string, unknown>>(req);
    b = {
      kind: String(j.kind ?? "") as GenerateInput["kind"],
      prompt: String(j.prompt ?? ""),
      model: String(j.model ?? ""),
      size: String(j.size ?? ""),
      n: Number(j.n ?? 1),
      sourceId: typeof j.sourceId === "string" ? j.sourceId : undefined,
    };
  }
  return json(await startGeneration(ctx, b), 202);
});
