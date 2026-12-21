import { SlidingLimit } from "@inferazo/auth";
import { issueTicket } from "@/lib/server/connect";
import { HttpError, handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

const ipOf = (req: Request) =>
  req.headers.get("x-real-ip") ?? req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? null;
const g = globalThis as unknown as { __izConnectTicket?: SlidingLimit };

/**
 * Inferazo Connect: a connected computer (Authorization: Bearer <device token>) gets a 60-second ticket for its
 * tunnel and the person's signed list of allowed local addresses. Called on every (re)connect and once a minute.
 */
export const POST = handle(async (req) => {
  g.__izConnectTicket ??= new SlidingLimit(30, 60_000);
  if (!g.__izConnectTicket.take(ipOf(req) ?? "?")) throw new HttpError(429, "Too many requests", "rate_limited");
  return json(
    await issueTicket(
      req.headers.get("authorization"),
      await readJson<{ version?: unknown }>(req).catch(() => ({})),
      ipOf(req),
    ),
  );
});
