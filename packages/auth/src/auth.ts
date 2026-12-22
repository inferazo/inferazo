import { passkey } from "@better-auth/passkey";
import { sso } from "@better-auth/sso";
import { loadConfig, log, SYSTEM_TENANT } from "@inferazo/core";
import { getDb, invitation, logActivity, member, organization, user, withTenant } from "@inferazo/db";
import * as schema from "@inferazo/db/schema";
import { account, verification } from "@inferazo/db/schema";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { nextCookies } from "better-auth/next-js";
import { captcha, magicLink, organization as organizationPlugin } from "better-auth/plugins";
import { and, asc, count, eq, gt, sql } from "drizzle-orm";
import { desktopHandoff } from "./handoff";
import { sendMail } from "./mail";
import {
  afterRemoteSession,
  beforeRemoteSession,
  installTenant,
  isRemoteRequest,
  isSignInPath,
  remoteClientIp,
  remoteSettings,
  takeRemoteSignIn,
} from "./remote";
import { issueSignInCode } from "./signin-code";
import {
  magicLinkRefusal,
  magicLinkRefusalForEmail,
  passkeyRefusal,
  provisionSsoMember,
  ssoTrust,
  tenantOfProviderId,
  weakSignInRefusal,
} from "./sso";

export const ROLES = ["owner", "admin", "member"] as const;
export type Role = (typeof ROLES)[number];

/**
 * Passkeys are bound to a host name (the relying party id). An address given as an IP (http://127.0.0.1:3000) cannot
 * carry passkeys, so there they use the same port on "localhost", which browsers treat as secure.
 */
export function passkeyRelyingParty(appUrl: string): { rpID: string; origin: string } {
  const u = new URL(appUrl);
  if (u.hostname === "127.0.0.1" || u.hostname === "[::1]") {
    u.hostname = "localhost";
    return { rpID: "localhost", origin: u.origin };
  }
  return { rpID: u.hostname, origin: u.origin };
}

/**
 * Which sign-in methods this server offers besides email links, passkeys and SSO (read by the sign-in page):
 * - Google: GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET (a Google Cloud OAuth client of type "Web application" with
 *   the redirect URI <APP_URL>/api/auth/callback/google).
 * - Email and password: on unless PASSWORD_SIGN_IN=0. A new address must be confirmed from its email first.
 * - Cloudflare Turnstile on sign-up, password sign-in, email links and password resets: TURNSTILE_SITE_KEY and
 *   TURNSTILE_SECRET_KEY. Off when unset (an office server without internet access cannot reach Cloudflare).
 */
export function signInOptions(): { google: boolean; password: boolean; turnstileSiteKey: string | null } {
  return {
    google: !!(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET),
    password: process.env.PASSWORD_SIGN_IN !== "0",
    turnstileSiteKey: (process.env.TURNSTILE_SECRET_KEY && process.env.TURNSTILE_SITE_KEY) || null,
  };
}

/** The endpoints Turnstile guards: everything that sends mail or tries a password. */
export const CAPTCHA_ENDPOINTS = [
  "/sign-up/email",
  "/sign-in/email",
  "/sign-in/magic-link",
  "/request-password-reset",
  "/send-verification-email",
];

/**
 * A password set at sign-up before its email was confirmed is remembered here (identifier
 * "unverified-password:<user id>", value: that password's hash) until the address is confirmed from the email we
 * sent. If the address gets confirmed another way first (Google, an email link, SSO all mark it confirmed), that
 * password was chosen by someone who never proved they own the address: it is removed at its first use, so nobody
 * can sign up with someone else's email, wait for them to arrive by Google, and then sign in as them.
 */
const UNVERIFIED_PASSWORD = "unverified-password:";

function build() {
  const cfg = loadConfig();
  const db = getDb(cfg.databaseUrl);
  const rp = passkeyRelyingParty(cfg.appUrl);

  return betterAuth({
    appName: "Inferazo",
    baseURL: cfg.appUrl,
    secret: process.env.BETTER_AUTH_SECRET || cfg.appSecret,
    database: drizzleAdapter(db, { provider: "pg", schema }),
    // better-auth telemetry is off by default; pinned off here too (and BETTER_AUTH_TELEMETRY=0 in env files).
    telemetry: { enabled: false },
    emailAndPassword: {
      enabled: signInOptions().password,
      requireEmailVerification: true,
      minPasswordLength: 10,
      maxPasswordLength: 128,
      resetPasswordTokenExpiresIn: 60 * 60,
      revokeSessionsOnPasswordReset: true,
      sendResetPassword: async ({ user: u, url }) => {
        await sendMail({
          to: u.email,
          subject: "Reset your Inferazo password",
          text: `Set a new Inferazo password:\n\n${url}\n\nThe link works once and expires in an hour. If you did not ask for it, ignore this email: your password stays as it is.`,
        });
      },
    },
    emailVerification: {
      sendOnSignUp: true,
      sendOnSignIn: true,
      autoSignInAfterVerification: true,
      expiresIn: 60 * 60 * 24,
      sendVerificationEmail: async ({ user: u, url }) => {
        await sendMail({
          to: u.email,
          subject: "Confirm your email for Inferazo",
          text: `Confirm this address to finish creating your Inferazo account:\n\n${url}\n\nThe link expires in 24 hours. If you did not sign up, ignore this email and no account is made for you.`,
        });
      },
    },
    socialProviders: signInOptions().google
      ? {
          google: {
            clientId: process.env.GOOGLE_CLIENT_ID as string,
            clientSecret: process.env.GOOGLE_CLIENT_SECRET as string,
            prompt: "select_account",
          },
        }
      : {},
    session: { expiresIn: 60 * 60 * 24 * 7, updateAge: 60 * 60 * 24 },
    advanced: { database: { generateId: () => crypto.randomUUID() } },
    // The SSO providers' own addresses (discovery, token, keys, userinfo) must be trusted for the plugin to call them.
    trustedOrigins: async () => [...new Set([cfg.appUrl, rp.origin, ...(await ssoTrust(db)).origins])],
    account: {
      encryptOAuthTokens: true,
      // An SSO sign-in may link to an existing account with the same email (account.create.before below refuses it
      // when that person belongs to another workspace).
      accountLinking: { enabled: true, trustedProviders: async () => (await ssoTrust(db)).providers },
    },
    hooks: {
      // Requests that came through the remote entry (from outside the office): refused unless remote access is set
      // to "Away from home", and sign-in steps are rate-limited per outside address (packages/auth/src/remote.ts).
      before: createAuthMiddleware(async (ctx) => {
        if (!isRemoteRequest(ctx.headers)) return;
        const tenantId = await installTenant(db);
        const mode = tenantId ? (await remoteSettings(db, tenantId)).mode : "off";
        if (mode !== "away")
          throw new APIError("FORBIDDEN", { message: "This server can only be used from the office network." });
        if (isSignInPath(ctx.path) && !takeRemoteSignIn(remoteClientIp(ctx.headers)))
          throw new APIError("TOO_MANY_REQUESTS", {
            message: "Too many sign-in attempts from this address. Wait 10 minutes and try again.",
          });
      }),
      // Adding or removing a passkey is written to the activity log of the workspace the person is in.
      after: createAuthMiddleware(async (ctx) => {
        const action =
          ctx.path === "/passkey/verify-registration"
            ? "auth.passkey_add"
            : ctx.path === "/passkey/delete-passkey"
              ? "auth.passkey_remove"
              : null;
        if (!action) return;
        const returned = ctx.context.returned as { name?: string | null } | Error | undefined;
        if (!returned || returned instanceof Error || returned instanceof Response) return;
        const sess = ctx.context.session;
        const orgId = (sess?.session as { activeOrganizationId?: string | null } | undefined)?.activeOrganizationId;
        if (!sess || !orgId) return;
        const name = action === "auth.passkey_add" ? (returned as { name?: string | null }).name : undefined;
        await withTenant(db, orgId, (tx) =>
          logActivity(tx, {
            tenantId: orgId,
            actorId: sess.user.id,
            actorEmail: sess.user.email,
            action,
            targetType: "user",
            targetId: sess.user.id,
            detail: name ? { name } : {},
          }),
        );
      }),
    },
    // SSO providers are written only by workspace admins through /api/settings/sso, never through the plugin's API.
    disabledPaths: [
      "/sso/register",
      "/sso/update-provider",
      "/sso/delete-provider",
      "/sso/providers",
      "/sso/get-provider",
      "/sso/request-domain-verification",
      "/sso/verify-domain",
      "/sso/saml2/sp/metadata",
    ],
    plugins: [
      // Always listed (a conditional entry loses the plugins' types); without keys it guards a path that never exists.
      captcha({
        provider: "cloudflare-turnstile",
        secretKey: process.env.TURNSTILE_SECRET_KEY ?? "",
        endpoints: signInOptions().turnstileSiteKey ? CAPTCHA_ENDPOINTS : ["/turnstile-is-off"],
      }),
      desktopHandoff(db),
      magicLink({
        expiresIn: 60 * 10,
        sendMagicLink: async ({ email, url }) => {
          const refusal = await magicLinkRefusalForEmail(db, email);
          if (refusal) throw new APIError("FORBIDDEN", { message: refusal });
          // The code stands for the same link, for the desktop app and other places the link opens elsewhere
          // (signin-code.ts).
          const code = await issueSignInCode(db, email, url);
          await sendMail({
            to: email,
            subject: `Your Inferazo sign-in code: ${code}`,
            text: `Sign in to Inferazo:\n\n${url}\n\nOr type this code where you asked to sign in (the desktop app, or another device):\n\n${code.slice(0, 3)} ${code.slice(3)}\n\nThe link and the code work once and expire in 10 minutes. If you did not ask for them, ignore this email.`,
          });
        },
      }),
      organizationPlugin({
        creatorRole: "owner",
        // SaaS: anyone may create a workspace (their trial). On-prem: only while no tenant exists yet.
        allowUserToCreateOrganization: async () => {
          if (cfg.mode === "saas") return true;
          const [r] = await db.select({ n: count() }).from(organization);
          return (r?.n ?? 0) === 0;
        },
        organizationLimit: cfg.mode === "saas" ? 3 : 1,
        invitationExpiresIn: 60 * 60 * 48,
        // No sendInvitationEmail here: better-auth runs that hook through runInBackgroundOrAwait, which logs and
        // swallows a failure, so an invite whose email bounced (seen live: SMTP 550) still showed "Waiting to join".
        // The invitations route sends it with sendInvitationMail and cancels the invitation when sending fails.
      }),
      passkey({
        rpID: rp.rpID,
        rpName: "Inferazo",
        origin: rp.origin,
        // Registration needs a signed-in, recent session (the plugin's default); the name is the person's choice.
        authenticatorSelection: { residentKey: "preferred", userVerification: "preferred" },
      }),
      sso({
        // One redirect URI for every workspace: <APP_URL>/api/auth/sso/callback.
        redirectURI: "/sso/callback",
        organizationProvisioning: { disabled: true },
        provisionUserOnEveryLogin: true,
        provisionUser: async ({ user: u, userInfo, provider }) => {
          await provisionSsoMember(db, {
            userId: u.id,
            email: u.email,
            providerId: provider.providerId,
            claims: userInfo,
          });
        },
      }),
      nextCookies(),
    ],
    databaseHooks: {
      user: {
        create: {
          before: async (u, ctx) => {
            if (cfg.mode !== "onprem") return { data: u };
            // A person the workspace's own SSO provider vouches for joins just in time.
            if (ctx?.path?.startsWith("/sso/callback")) return { data: u };
            // On-prem: the first person becomes the admin; after that, only invited addresses.
            const [r] = await db.select({ n: count() }).from(user);
            if ((r?.n ?? 0) === 0) return { data: u };
            const inv = await db
              .select({ id: invitation.id })
              .from(invitation)
              .where(
                and(
                  eq(invitation.email, u.email.toLowerCase()),
                  eq(invitation.status, "pending"),
                  gt(invitation.expiresAt, new Date()),
                ),
              )
              .limit(1);
            if (inv.length === 0) {
              throw new APIError("FORBIDDEN", { message: "This server is invite-only. Ask your administrator." });
            }
            return { data: u };
          },
        },
      },
      account: {
        create: {
          after: async (a, ctx) => {
            if (a.providerId !== "credential" || ctx?.path !== "/sign-up/email" || !a.password) return;
            await db.delete(verification).where(eq(verification.identifier, UNVERIFIED_PASSWORD + a.userId));
            await db.insert(verification).values({
              id: crypto.randomUUID(),
              identifier: UNVERIFIED_PASSWORD + a.userId,
              value: a.password,
              expiresAt: new Date(Date.now() + 1000 * 60 * 60 * 24 * 365 * 5),
            });
          },
          // An SSO identity may be linked to an existing person only if they belong to no workspace but the
          // provider's: a workspace's provider can never take over someone from another workspace.
          before: async (a) => {
            const tenant = tenantOfProviderId(a.providerId);
            if (!tenant) return { data: a };
            const ms = await db
              .select({ orgId: member.organizationId })
              .from(member)
              .where(eq(member.userId, a.userId));
            if (ms.some((m) => m.orgId !== tenant))
              throw new APIError("FORBIDDEN", {
                message: "This email belongs to another workspace. Sign in with an email link instead.",
              });
            return { data: a };
          },
        },
      },
      session: {
        create: {
          before: async (s, ctx) => {
            // Someone their identity provider deactivated (SCIM) who belongs to no workspace any more may not sign in.
            const blocked = await db.execute<{ b: boolean }>(sql`select scim_user_blocked(${s.userId}) as b`);
            if (blocked.rows[0]?.b)
              throw new APIError("FORBIDDEN", { message: "Your account was deactivated by your organisation." });
            // Magic links are refused where SSO is required (break-glass owner excepted), at use as well as request.
            if (ctx?.path?.startsWith("/magic-link")) {
              const refusal = await magicLinkRefusal(db, s.userId);
              if (refusal) throw new APIError("FORBIDDEN", { message: refusal });
            }
            // Passwords and Google follow the email link's rules.
            const weak = ctx?.path?.startsWith("/callback/google")
              ? ("Google" as const)
              : ctx?.path === "/sign-in/email"
                ? ("a password" as const)
                : ctx?.path === "/verify-email"
                  ? ("an email link" as const)
                  : null;
            if (weak) {
              const refusal = await weakSignInRefusal(db, s.userId, weak);
              if (refusal) throw new APIError("FORBIDDEN", { message: refusal });
            }
            if (ctx?.path === "/verify-email")
              // The person who chose the password confirmed the address from our email: the password is theirs.
              await db.delete(verification).where(eq(verification.identifier, UNVERIFIED_PASSWORD + s.userId));
            if (ctx?.path === "/sign-in/email") {
              const [mark] = await db
                .select({ value: verification.value })
                .from(verification)
                .where(eq(verification.identifier, UNVERIFIED_PASSWORD + s.userId));
              if (mark) {
                await db.delete(verification).where(eq(verification.identifier, UNVERIFIED_PASSWORD + s.userId));
                const [cred] = await db
                  .select({ id: account.id, password: account.password })
                  .from(account)
                  .where(and(eq(account.userId, s.userId), eq(account.providerId, "credential")));
                // Unchanged since sign-up (a reset sets a new one): it was never proved, so it goes.
                if (cred && cred.password === mark.value) {
                  await db.delete(account).where(eq(account.id, cred.id));
                  log.warn("unconfirmed password removed", { tenant_id: SYSTEM_TENANT, user_id: s.userId });
                  throw new APIError("FORBIDDEN", {
                    message:
                      "This password was set before the email address was confirmed, so it was removed. Use Forgot password to set a new one.",
                  });
                }
              }
            }
            // Passkeys too where SSO is required; they do count as strong sign-in for admins.
            if (ctx?.path?.startsWith("/passkey/")) {
              const refusal = await passkeyRefusal(db, s.userId);
              if (refusal) throw new APIError("FORBIDDEN", { message: refusal });
            }
            const m = await db
              .select({ orgId: member.organizationId })
              .from(member)
              .where(eq(member.userId, s.userId))
              .orderBy(asc(member.createdAt))
              .limit(1);
            // From outside the office: passkey or SSO, an added device, and a shorter session (remote.ts).
            const remote = await beforeRemoteSession(db, { userId: s.userId, path: ctx?.path, headers: ctx?.headers });
            if (remote && "refusal" in remote) throw new APIError("FORBIDDEN", { message: remote.refusal });
            return {
              data: {
                ...s,
                ...(remote ? { expiresAt: remote.expiresAt } : {}),
                activeOrganizationId: m[0]?.orgId ?? null,
              },
            };
          },
          after: async (s, ctx) => {
            await afterRemoteSession(db, { sessionId: s.id, userId: s.userId, path: ctx?.path, headers: ctx?.headers });
            const orgId = (s as { activeOrganizationId?: string | null }).activeOrganizationId;
            if (!orgId) {
              log.info("sign-in without a tenant yet", { tenant_id: SYSTEM_TENANT, user_id: s.userId });
              return;
            }
            const [u] = await db.select({ email: user.email }).from(user).where(eq(user.id, s.userId));
            await withTenant(db, orgId, (tx) =>
              logActivity(tx, {
                tenantId: orgId,
                actorId: s.userId,
                actorEmail: u?.email,
                action: "auth.sign_in",
                detail: signInMethod(ctx?.path),
              }),
            );
            log.info("sign-in", { tenant_id: orgId, user_id: s.userId });
          },
        },
      },
    },
  });
}

/** How a session was made, for the activity log (SSO sign-ins are logged with their provider when provisioned). */
function signInMethod(path: string | undefined): Record<string, string> {
  if (path?.startsWith("/magic-link")) return { method: "magic_link" };
  if (path?.startsWith("/passkey/")) return { method: "passkey" };
  if (path?.startsWith("/sso/")) return { method: "sso" };
  if (path?.startsWith("/callback/google")) return { method: "google" };
  if (path === "/sign-in/email") return { method: "password" };
  if (path === "/verify-email") return { method: "email_confirmation" };
  if (path === "/desktop-handoff/redeem") return { method: "desktop_handoff" };
  return {};
}

export type Auth = ReturnType<typeof build>;

const g = globalThis as unknown as { __inferazoAuth?: Auth };

export function getAuth(): Auth {
  if (!g.__inferazoAuth) g.__inferazoAuth = build();
  return g.__inferazoAuth;
}

/** The invitation email; throws when it cannot be sent (apps/web/app/api/admin/invitations/route.ts). */
export async function sendInvitationMail(inv: {
  id: string;
  email: string;
  role: string;
  tenantId: string;
  tenantName: string;
  inviterEmail: string;
}): Promise<void> {
  const appUrl = loadConfig().appUrl;
  await sendMail({
    to: inv.email,
    tenantId: inv.tenantId,
    subject: `You're invited to ${inv.tenantName} on Inferazo`,
    text: `${inv.inviterEmail} invited you to ${inv.tenantName} as ${inv.role}.\n\nSign in with this email address at ${appUrl}/sign-in and accept the invitation at:\n${appUrl}/accept-invite?id=${inv.id}\n`,
  });
}
