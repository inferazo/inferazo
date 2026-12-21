import { passkey } from "@better-auth/passkey";
import { sso } from "@better-auth/sso";
import { loadConfig, log, SYSTEM_TENANT } from "@inferazo/core";
import { getDb, invitation, logActivity, member, organization, user, withTenant } from "@inferazo/db";
import * as schema from "@inferazo/db/schema";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { nextCookies } from "better-auth/next-js";
import { magicLink, organization as organizationPlugin } from "better-auth/plugins";
import { and, asc, count, eq, gt, sql } from "drizzle-orm";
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
    emailAndPassword: { enabled: false },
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
        sendInvitationEmail: async (data) => {
          await sendMail({
            to: data.email,
            tenantId: data.organization.id,
            subject: `You're invited to ${data.organization.name} on Inferazo`,
            text: `${data.inviter.user.email} invited you to ${data.organization.name} as ${data.role}.\n\nSign in with this email address at ${cfg.appUrl}/sign-in and accept the invitation at:\n${cfg.appUrl}/accept-invite?id=${data.id}\n`,
          });
        },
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
  return {};
}

export type Auth = ReturnType<typeof build>;

const g = globalThis as unknown as { __inferazoAuth?: Auth };

export function getAuth(): Auth {
  if (!g.__inferazoAuth) g.__inferazoAuth = build();
  return g.__inferazoAuth;
}
