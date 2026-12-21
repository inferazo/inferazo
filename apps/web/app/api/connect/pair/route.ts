import { SlidingLimit } from "@inferazo/auth";
import { pairDevice } from "@/lib/server/connect";
import { HttpError, handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

const ipOf = (req: Request) =>
  req.headers.get("x-real-ip") ?? req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? null;
const g = globalThis as unknown as { __izConnectPair?: SlidingLimit };

/** Inferazo Connect: the client swaps a one-time pairing code for its device token (no session; 10 tries a minute). */
export const POST = handle(async (req) => {
  g.__izConnectPair ??= new SlidingLimit(10, 60_000);
  if (!g.__izConnectPair.take(ipOf(req) ?? "?"))
    throw new HttpError(429, "Too many tries; wait a minute", "rate_limited");
  return json(await pairDevice(await readJson<Record<string, unknown>>(req), ipOf(req)));
});
