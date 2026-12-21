import { loadConfig } from "@inferazo/core";
import { UPLOAD_LIMITS } from "@inferazo/data";
import { requireTenant } from "@/lib/server/context";
import { addConnection, addUpload, type ConnectionInput, dataPrivacyFor, listSources } from "@/lib/server/data";
import { HttpError, handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";
export const maxDuration = 180;

/** The data sources I can ask (mine and the workspace's shared ones), and what this install allows. */
export const GET = handle(async (req) => {
  const ctx = await requireTenant(req);
  return json({
    sources: await listSources(ctx),
    mode: loadConfig().mode,
    canConnect: ctx.role === "owner" || ctx.role === "admin",
    maxUploadBytes: UPLOAD_LIMITS.bytes,
    privacy: await dataPrivacyFor(ctx),
  });
});

/** Add a source: JSON {kind: postgres|mysql, host, port, database, user, password, ssl} or a multipart file upload. */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  if ((req.headers.get("content-type") ?? "").includes("multipart/form-data")) {
    const form = await req.formData().catch(() => {
      throw new HttpError(400, "Send the file as multipart form data");
    });
    const file = form.get("file");
    if (!(file instanceof File)) throw new HttpError(400, "No file in the upload");
    const name = form.get("name");
    return json(
      { source: await addUpload(ctx, file, typeof name === "string" ? name : null, form.get("workspace") === "1") },
      201,
    );
  }
  return json({ source: await addConnection(ctx, await readJson<ConnectionInput>(req)) }, 201);
});
