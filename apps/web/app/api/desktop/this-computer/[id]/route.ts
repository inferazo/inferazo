import { handle, json, readJson } from "@/lib/server/http";
import { answerDesktop } from "@/lib/server/this-computer";

export const dynamic = "force-dynamic";

type P = { params: Promise<{ id: string }> };

/** This computer: the desktop app's answer to one request (approved with its result, denied or expired). */
export const POST = handle(async (req, { params }: P) =>
  json(
    await answerDesktop(
      req.headers.get("authorization"),
      (await params).id,
      await readJson<Record<string, unknown>>(req).catch(() => ({})),
    ),
  ),
);
