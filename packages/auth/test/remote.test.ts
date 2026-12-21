import { describe, expect, it } from "vitest";
import {
  cleanRemoteSettings,
  cookieOf,
  type DeviceState,
  ingressSecret,
  isRemoteRequest,
  isSignInPath,
  REMOTE_DEFAULTS,
  REMOTE_HEADER,
  type RemoteSettings,
  remoteClientIp,
  remoteSignInDecision,
  SlidingLimit,
  signInMethodOf,
} from "../src/remote";

const SECRET = "entry-secret-0123456789abcdef";
const env = { INFERAZO_MODE: "onprem", REMOTE_INGRESS_SECRET: SECRET };
const away: RemoteSettings = { ...REMOTE_DEFAULTS, mode: "away" };
const device = (o: Partial<DeviceState> = {}): DeviceState => ({
  id: "d1",
  name: "Amina's iPhone",
  status: "active",
  userId: null,
  email: null,
  ...o,
});
const who = { userId: "u1", email: "amina@firm.example" };

describe("remote access: which requests are from outside", () => {
  it("only a request carrying the remote entry's secret is remote", () => {
    expect(isRemoteRequest(new Headers({ [REMOTE_HEADER]: SECRET }), env)).toBe(true);
    expect(isRemoteRequest(new Headers({ [REMOTE_HEADER]: "guess" }), env)).toBe(false);
    expect(isRemoteRequest(new Headers({ [REMOTE_HEADER]: `${SECRET}x` }), env)).toBe(false);
    expect(isRemoteRequest(new Headers(), env)).toBe(false);
    expect(isRemoteRequest(null, env)).toBe(false);
  });

  it("without a secret of 24+ characters, or on Inferazo Cloud, nothing is remote", () => {
    expect(ingressSecret({ REMOTE_INGRESS_SECRET: "short" })).toBeNull();
    expect(isRemoteRequest(new Headers({ [REMOTE_HEADER]: "short" }), { REMOTE_INGRESS_SECRET: "short" })).toBe(false);
    expect(isRemoteRequest(new Headers({ [REMOTE_HEADER]: "" }), {})).toBe(false);
    expect(isRemoteRequest(new Headers({ [REMOTE_HEADER]: SECRET }), { ...env, INFERAZO_MODE: "saas" })).toBe(false);
  });

  it("reads the outside address the entry wrote, and nothing odd", () => {
    expect(remoteClientIp(new Headers({ "x-forwarded-for": "203.0.113.7" }))).toBe("203.0.113.7");
    expect(remoteClientIp(new Headers({ "x-forwarded-for": "2001:db8::1, 10.0.0.1" }))).toBe("2001:db8::1");
    expect(remoteClientIp(new Headers({ "x-forwarded-for": "<script>" }))).toBe("unknown");
    expect(remoteClientIp(new Headers())).toBe("unknown");
  });

  it("reads the device cookie among others", () => {
    expect(cookieOf(new Headers({ cookie: "a=1; iz_device=tok%3D1; b=2" }), "iz_device")).toBe("tok=1");
    expect(cookieOf(new Headers({ cookie: "xiz_device=no" }), "iz_device")).toBeNull();
    expect(cookieOf(new Headers(), "iz_device")).toBeNull();
  });
});

describe("remote access: settings", () => {
  it("defaults are off and strict; junk falls back to them", () => {
    expect(cleanRemoteSettings(undefined)).toEqual(REMOTE_DEFAULTS);
    expect(REMOTE_DEFAULTS).toMatchObject({ mode: "off", requireStrongAuth: true, requireDevice: true });
    expect(
      cleanRemoteSettings({ mode: "everywhere", provider: "ngrok", sessionHours: 9999, relayPort: 0, tls: "none" }),
    ).toEqual(REMOTE_DEFAULTS);
  });

  it("keeps valid values and refuses a relay address that is not a host name", () => {
    const s = cleanRemoteSettings({
      mode: "away",
      provider: "cloudflare",
      relayHost: " Relay.Firm.example ",
      relayPort: 7443,
      tls: "internal",
      requireStrongAuth: false,
      requireDevice: false,
      sessionHours: 4,
    });
    expect(s).toEqual({
      mode: "away",
      provider: "cloudflare",
      relayHost: "relay.firm.example",
      relayPort: 7443,
      tls: "internal",
      requireStrongAuth: false,
      requireDevice: false,
      sessionHours: 4,
    });
    expect(cleanRemoteSettings({ relayHost: 'x"\nauth.token = "y' }).relayHost).toBe("");
    expect(cleanRemoteSettings({ relayHost: "https://relay.example" }).relayHost).toBe("");
    expect(cleanRemoteSettings({ relayHost: "203.0.113.10" }).relayHost).toBe("203.0.113.10");
  });
});

describe("remote access: may this person sign in from outside?", () => {
  const now = new Date("2026-12-17T10:00:00Z");

  it("never unless the mode is Away from home", () => {
    for (const mode of ["off", "lan"] as const) {
      const d = remoteSignInDecision({ settings: { ...away, mode }, method: "passkey", device: device(), ...who });
      expect(d).toMatchObject({ ok: false, reason: "off" });
    }
  });

  it("an email link is refused when a passkey or SSO is required; passkey and SSO pass", () => {
    expect(remoteSignInDecision({ settings: away, method: "magic_link", device: device(), ...who })).toMatchObject({
      ok: false,
      reason: "strong_auth",
    });
    expect(remoteSignInDecision({ settings: away, method: "other", device: device(), ...who }).ok).toBe(false);
    expect(remoteSignInDecision({ settings: away, method: "passkey", device: device(), ...who }).ok).toBe(true);
    expect(remoteSignInDecision({ settings: away, method: "sso", device: device(), ...who }).ok).toBe(true);
    const loose = { ...away, requireStrongAuth: false };
    expect(remoteSignInDecision({ settings: loose, method: "magic_link", device: device(), ...who }).ok).toBe(true);
  });

  it("needs an added, active device when devices are required", () => {
    for (const dev of [null, device({ status: "revoked" }), device({ status: "invited" })]) {
      expect(remoteSignInDecision({ settings: away, method: "passkey", device: dev, ...who })).toMatchObject({
        ok: false,
        reason: "device",
      });
    }
    expect(
      remoteSignInDecision({ settings: { ...away, requireDevice: false }, method: "passkey", device: null, ...who }).ok,
    ).toBe(true);
  });

  it("a device belongs to its first person, or to the invited email", () => {
    const first = remoteSignInDecision({ settings: away, method: "passkey", device: device(), ...who });
    expect(first).toMatchObject({ ok: true, bindDevice: true });
    const mine = remoteSignInDecision({ settings: away, method: "passkey", device: device({ userId: "u1" }), ...who });
    expect(mine).toMatchObject({ ok: true, bindDevice: false });
    expect(
      remoteSignInDecision({ settings: away, method: "passkey", device: device({ userId: "u2" }), ...who }),
    ).toMatchObject({ ok: false, reason: "device_owner" });
    expect(
      remoteSignInDecision({
        settings: away,
        method: "passkey",
        device: device({ email: "ben@firm.example" }),
        ...who,
      }),
    ).toMatchObject({ ok: false, reason: "device_owner" });
    expect(
      remoteSignInDecision({
        settings: away,
        method: "passkey",
        device: device({ email: "AMINA@firm.example" }),
        ...who,
      }),
    ).toMatchObject({ ok: true, bindDevice: true });
  });

  it("a remote session ends after the configured hours", () => {
    const d = remoteSignInDecision({
      settings: { ...away, sessionHours: 4 },
      method: "sso",
      device: device(),
      ...who,
      now,
    });
    expect(d.ok && d.expiresAt.toISOString()).toBe("2026-12-17T14:00:00.000Z");
  });
});

describe("remote access: sign-in rate limit", () => {
  it("allows max attempts per key in the window, then refuses until it has passed", () => {
    const l = new SlidingLimit(3, 1000);
    expect([l.take("a", 0), l.take("a", 10), l.take("a", 20), l.take("a", 30)]).toEqual([true, true, true, false]);
    expect(l.take("b", 30)).toBe(true);
    expect(l.take("a", 999)).toBe(false);
    expect(l.take("a", 1001)).toBe(true);
  });

  it("knows the sign-in steps", () => {
    for (const p of ["/sign-in/magic-link", "/magic-link/verify", "/passkey/verify-authentication", "/sso/callback/x"])
      expect(isSignInPath(p)).toBe(true);
    for (const p of ["/get-session", "/passkey/list-user-passkeys", undefined]) expect(isSignInPath(p)).toBe(false);
    expect(signInMethodOf("/magic-link/verify")).toBe("magic_link");
    expect(signInMethodOf("/passkey/verify-authentication")).toBe("passkey");
    expect(signInMethodOf("/sso/callback/sso-t1")).toBe("sso");
    expect(signInMethodOf(undefined)).toBe("other");
  });
});
