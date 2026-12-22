/**
 * Desktop sign-in through the system browser ("desktop handoff").
 *
 * Google refuses its sign-in page inside embedded app windows (the desktop app's window is one), so the desktop app
 * opens the server's /sign-in/desktop page in the person's own browser. They sign in there (Google, or any other
 * way), see the short code the app shows, and press "Sign in the desktop app". The app's window, which has been
 * asking all along, then gets a session of its own: a new session made for the app, not a copy of the browser's, so
 * signing out in one leaves the other alone, and every session rule (SCIM block, remote access) runs for it as for any
 * other sign-in (path "/desktop-handoff/redeem" in auth.ts).
 *
 * Kept in better-auth's verification table (identifier "desktop-handoff:<id>"): the id travels in the browser's
 * address, the key stays in the app's window and is stored hashed. A handoff lasts 10 minutes, is approved once and
 * redeemed once. Approving needs a signed-in browser and a click; the code shown on both sides is the check that the
 * browser tab belongs to this app (someone sending you their own handoff link would show a code your app doesn't).
 */
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { verification } from "@inferazo/db/schema";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint, sessionMiddleware } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { eq } from "drizzle-orm";

export const HANDOFF_TTL_MS = 10 * 60 * 1000;
const PREFIX = "desktop-handoff:";

type Db = any;
export type Handoff = { kh: string; code: string; userId: string | null; at: number };

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** Four letters the person compares between the app and the browser; no look-alikes (0/O, 1/I/L). */
export function handoffCode(): string {
  const abc = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  let s = "";
  for (let i = 0; i < 4; i++) s += abc[randomInt(0, abc.length)];
  return s;
}

/** Ids and keys are 128-bit random, base64url. */
const rand = () => randomBytes(16).toString("base64url");
const validId = (s: unknown): s is string => typeof s === "string" && /^[A-Za-z0-9_-]{16,64}$/.test(s);

export function keyMatches(h: Handoff, key: string): boolean {
  const a = Buffer.from(h.kh, "hex");
  const b = Buffer.from(sha(key), "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

async function load(db: Db, id: string, now = new Date()): Promise<Handoff | null> {
  const [row] = await db
    .select()
    .from(verification)
    .where(eq(verification.identifier, PREFIX + id));
  if (!row) return null;
  if (row.expiresAt <= now) {
    await db.delete(verification).where(eq(verification.identifier, PREFIX + id));
    return null;
  }
  try {
    return JSON.parse(row.value) as Handoff;
  } catch {
    return null;
  }
}

export async function startHandoff(db: Db, now = new Date()): Promise<{ id: string; key: string; code: string }> {
  const id = rand();
  const key = rand();
  const code = handoffCode();
  const value: Handoff = { kh: sha(key), code, userId: null, at: now.getTime() };
  await db.insert(verification).values({
    id: crypto.randomUUID(),
    identifier: PREFIX + id,
    value: JSON.stringify(value),
    expiresAt: new Date(now.getTime() + HANDOFF_TTL_MS),
  });
  return { id, key, code };
}

/** The browser side: what to show before the click (null: gone, expired or already used). */
export async function describeHandoff(db: Db, id: string) {
  if (!validId(id)) return null;
  const h = await load(db, id);
  return h ? { code: h.code, startedAt: h.at, approved: !!h.userId } : null;
}

/** The signed-in browser's click. A handoff is approved once, for one person. */
export async function approveHandoff(db: Db, id: string, userId: string): Promise<boolean> {
  if (!validId(id)) return false;
  const h = await load(db, id);
  if (!h || h.userId) return false;
  await db
    .update(verification)
    .set({ value: JSON.stringify({ ...h, userId }), updatedAt: new Date() })
    .where(eq(verification.identifier, PREFIX + id));
  return true;
}

/** The app's question: "waiting", "gone", or the approved person's id (the handoff is used up). */
export async function takeHandoff(db: Db, id: string, key: string): Promise<"waiting" | "gone" | { userId: string }> {
  if (!validId(id) || typeof key !== "string") return "gone";
  const h = await load(db, id);
  if (!h || !keyMatches(h, key)) return "gone";
  if (!h.userId) return "waiting";
  const gone = await db
    .delete(verification)
    .where(eq(verification.identifier, PREFIX + id))
    .returning();
  // Two polls at once: only the one that deleted the row signs in.
  if (!gone.length) return "gone";
  return { userId: h.userId };
}

/** The better-auth plugin: /api/auth/desktop-handoff/{start,info,approve,redeem}. */
export function desktopHandoff(db: Db): BetterAuthPlugin {
  return {
    id: "desktop-handoff",
    endpoints: {
      desktopHandoffStart: createAuthEndpoint("/desktop-handoff/start", { method: "POST" }, async (ctx) =>
        ctx.json(await startHandoff(db)),
      ),
      desktopHandoffInfo: createAuthEndpoint("/desktop-handoff/info", { method: "POST" }, async (ctx) => {
        const d = await describeHandoff(db, (ctx.body as { id?: unknown })?.id as string);
        if (!d)
          throw new APIError("NOT_FOUND", { message: "This sign-in request has expired. Start again in the app." });
        return ctx.json(d);
      }),
      desktopHandoffApprove: createAuthEndpoint(
        "/desktop-handoff/approve",
        { method: "POST", use: [sessionMiddleware] },
        async (ctx) => {
          const ok = await approveHandoff(
            db,
            (ctx.body as { id?: unknown })?.id as string,
            ctx.context.session.user.id,
          );
          if (!ok)
            throw new APIError("BAD_REQUEST", {
              message: "This sign-in request has expired or was already used. Start again in the app.",
            });
          return ctx.json({ ok: true });
        },
      ),
      desktopHandoffRedeem: createAuthEndpoint("/desktop-handoff/redeem", { method: "POST" }, async (ctx) => {
        const b = (ctx.body ?? {}) as { id?: unknown; key?: unknown };
        const r = await takeHandoff(db, b.id as string, b.key as string);
        if (r === "waiting" || r === "gone") return ctx.json({ status: r });
        const u = await ctx.context.internalAdapter.findUserById(r.userId);
        if (!u) return ctx.json({ status: "gone" });
        // A new session for the app; databaseHooks.session.create (auth.ts) refuse it like any other sign-in.
        const session = await ctx.context.internalAdapter.createSession(u.id);
        if (!session) throw new APIError("INTERNAL_SERVER_ERROR", { message: "Could not sign in" });
        await setSessionCookie(ctx, { session, user: u });
        return ctx.json({ status: "done" });
      }),
    },
  };
}
