import { SlidingLimit } from "@inferazo/auth";
import { HttpError, handle, json, readJson } from "@/lib/server/http";
import { pollDesktop } from "@/lib/server/this-computer";

export const dynamic = "force-dynamic";

const ipOf = (req: Request) =>
  req.headers.get("x-real-ip") ?? req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? null;
const g = globalThis as unknown as { __izThisComputerPoll?: SlidingLimit };

/**
 * This computer: the desktop app (Authorization: Bearer <device token>) long-polls up to 25 s for requests from the
 * person's bots, saying whether its switch is on (lib/server/this-computer.ts).
 */
export const POST = handle(async (req) => {
  g.__izThisComputerPoll ??= new SlidingLimit(60, 60_000);
  if (!g.__izThisComputerPoll.take(ipOf(req) ?? "?")) throw new HttpError(429, "Too many requests", "rate_limited");
  const body = await readJson<{ enabled?: unknown }>(req).catch(() => ({}));
  return json(await pollDesktop(req.headers.get("authorization"), body));
});
