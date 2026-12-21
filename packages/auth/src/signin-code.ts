/**
 * A 6-digit code beside the emailed sign-in link, for places where the link opens somewhere else: the desktop app
 * (a link in the email opens the system browser, not the app's window, so the app never got the session; found in
 * the live test on 21 Dec 2026), or a phone that reads mail while the computer signs in.
 *
 * The code is not a second way to sign in. It stands for the link itself: typing it hands back the same
 * /api/auth/magic-link/verify address the email carries, and the page opens that, so every check on a magic-link
 * sign-in (SSO required, SCIM block, remote rules, the link working once and for 10 minutes) still applies.
 *
 * Kept in better-auth's own verification table (identifier "signin-code:<email>"), hashed, five tries, then gone.
 */
import { createHash, randomInt, timingSafeEqual } from "node:crypto";
import { verification } from "@inferazo/db/schema";
import { and, eq, gt } from "drizzle-orm";

export const SIGNIN_CODE_TRIES = 5;
const TTL_MS = 10 * 60 * 1000; // the link's own lifetime (magicLink expiresIn)

type Db = any;
type Stored = { h: string; url: string; n: number };

const idFor = (email: string) => `signin-code:${email.trim().toLowerCase()}`;
const hash = (code: string) => createHash("sha256").update(code).digest("hex");

/** Six digits, leading zeros kept. */
export function newSignInCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

/** Only digits count, so "123 456" and "123-456" are the same code. */
export function normaliseSignInCode(code: string): string {
  return code.replace(/\D/g, "");
}

/** Store a code for this email standing for `url` (the magic-link address); an older code for the email ends. */
export async function issueSignInCode(db: Db, email: string, url: string, now = new Date()): Promise<string> {
  const code = newSignInCode();
  const identifier = idFor(email);
  await db.delete(verification).where(eq(verification.identifier, identifier));
  const value: Stored = { h: hash(code), url, n: 0 };
  await db.insert(verification).values({
    id: crypto.randomUUID(),
    identifier,
    value: JSON.stringify(value),
    expiresAt: new Date(now.getTime() + TTL_MS),
  });
  return code;
}

/**
 * The link address for a right code, once; null for a wrong, used or expired one. A wrong code uses up a try and the
 * fifth wrong one ends the code (a new link must be asked for).
 */
export async function redeemSignInCode(db: Db, email: string, code: string, now = new Date()): Promise<string | null> {
  const digits = normaliseSignInCode(code);
  if (digits.length !== 6) return null;
  const identifier = idFor(email);
  const [row] = await db
    .select()
    .from(verification)
    .where(and(eq(verification.identifier, identifier), gt(verification.expiresAt, now)))
    .limit(1);
  if (!row) return null;
  let stored: Stored;
  try {
    stored = JSON.parse(row.value);
  } catch {
    await db.delete(verification).where(eq(verification.id, row.id));
    return null;
  }
  const a = Buffer.from(stored.h, "hex");
  const b = Buffer.from(hash(digits), "hex");
  if (a.length === b.length && timingSafeEqual(a, b)) {
    await db.delete(verification).where(eq(verification.id, row.id));
    return stored.url;
  }
  const n = stored.n + 1;
  if (n >= SIGNIN_CODE_TRIES) await db.delete(verification).where(eq(verification.id, row.id));
  else
    await db
      .update(verification)
      .set({ value: JSON.stringify({ ...stored, n }) })
      .where(eq(verification.id, row.id));
  return null;
}
