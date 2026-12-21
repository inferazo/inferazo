import { HttpError, handle, json } from "@/lib/server/http";
import { askStatus, checkInternalToken } from "@/lib/server/this-computer";

export const dynamic = "force-dynamic";

type P = { params: Promise<{ id: string }> };

/** This computer, for the worker only: where one request stands (waiting, sent, approved with its result, ...). */
export const GET = handle(async (req, { params }: P) => {
  if (!checkInternalToken(req.headers.get("authorization"))) throw new HttpError(401, "Not allowed");
  return json(await askStatus(new URL(req.url).searchParams.get("tenantId") ?? "", (await params).id));
});
