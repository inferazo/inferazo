import { createFromZip } from "@/lib/server/codespace/service";
import { zipLimitBytes } from "@/lib/server/codespace/zip";
import { requireTenant } from "@/lib/server/context";
import { HttpError, handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** New project from a zip (multipart: file, name?, acknowledged=1 on Inferazo Cloud). */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  const len = Number(req.headers.get("content-length") ?? 0);
  if (len > zipLimitBytes() + 64 * 1024)
    throw new HttpError(413, `The zip is larger than ${zipLimitBytes() / 1024 / 1024} MB`);
  const fd = await req.formData().catch(() => {
    throw new HttpError(400, "Send the zip as multipart form data");
  });
  const { loadConfig } = await import("@inferazo/core");
  if (loadConfig().mode === "saas" && fd.get("acknowledged") !== "1")
    throw new HttpError(400, "Read and accept the notice about your code first", "notice_required");
  const file = fd.get("file");
  if (!(file instanceof File)) throw new HttpError(400, "Attach a .zip file");
  if (file.size > zipLimitBytes())
    throw new HttpError(413, `The zip is larger than ${zipLimitBytes() / 1024 / 1024} MB`);
  const name = String(fd.get("name") ?? file.name.replace(/\.zip$/i, ""));
  return json(await createFromZip(ctx, name, new Uint8Array(await file.arrayBuffer())), 201);
});
