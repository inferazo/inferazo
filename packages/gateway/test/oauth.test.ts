import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  apiCall,
  authorizeUrl,
  endpoints,
  exchangeCode,
  type OAuthApp,
  type OAuthTokens,
  pkce,
  refreshTokens,
  TokenSource,
} from "../src/connectors/oauth";
import { type FakeProviders, startFakeProviders } from "./fake-providers";

let fake: FakeProviders;
let e: ReturnType<typeof endpoints>;
const google: OAuthApp = { provider: "google", clientId: "g-client", clientSecret: "g-secret" };
const microsoft: OAuthApp = {
  provider: "microsoft",
  clientId: "m-client",
  clientSecret: "m-secret",
  directoryId: "91be0c55-0000-0000-0000-000000000e12",
};

beforeAll(async () => {
  fake = await startFakeProviders();
  e = endpoints(fake.env);
});
afterAll(() => fake.close());
beforeEach(() => {
  fake.reset();
  fake.state.expiresIn = 3600;
  fake.state.apps = {};
});

describe("authorizeUrl", () => {
  it("Google: offline access, consent prompt, PKCE S256, the office's own client id and our redirect", () => {
    const { challenge } = pkce();
    const u = new URL(
      authorizeUrl(
        google,
        {
          redirectUri: "https://ai.office.local/connectors/callback/google",
          scopes: ["a", "b"],
          state: "st",
          challenge,
        },
        e,
      ),
    );
    expect(u.origin + u.pathname).toBe(`${fake.url}/google-accounts/o/oauth2/v2/auth`);
    expect(Object.fromEntries(u.searchParams)).toMatchObject({
      client_id: "g-client",
      redirect_uri: "https://ai.office.local/connectors/callback/google",
      response_type: "code",
      scope: "a b",
      state: "st",
      code_challenge: challenge,
      code_challenge_method: "S256",
      access_type: "offline",
      prompt: "consent",
    });
  });

  it("Microsoft: the office's directory id in the path", () => {
    const u = new URL(
      authorizeUrl(microsoft, { redirectUri: "r", scopes: ["offline_access"], state: "s", challenge: "c" }, e),
    );
    expect(u.pathname).toBe(`/ms/${microsoft.directoryId}/oauth2/v2.0/authorize`);
    expect(u.searchParams.get("code_challenge_method")).toBe("S256");
    expect(u.searchParams.get("access_type")).toBeNull();
  });

  it("Microsoft: a directory id that could change the URL is refused", () => {
    for (const bad of ["../evil", "a/b", "x?y=1", "a b"]) {
      expect(() =>
        authorizeUrl(
          { ...microsoft, directoryId: bad },
          { redirectUri: "r", scopes: [], state: "s", challenge: "c" },
          e,
        ),
      ).toThrow(/Directory/);
    }
  });

  it("pkce challenge is the S256 of the verifier", async () => {
    const { verifier, challenge } = pkce();
    const { createHash } = await import("node:crypto");
    expect(challenge).toBe(createHash("sha256").update(verifier).digest("base64url"));
  });
});

describe("code exchange and refresh", () => {
  it("exchanges a code with the verifier and redirect uri, at the right token endpoint", async () => {
    fake.state.apps.google = { clientId: "g-client", clientSecret: "g-secret" };
    const t = await exchangeCode(google, { code: "good-code-1", verifier: "v", redirectUri: "https://x/cb" }, e);
    expect(t.accessToken).toMatch(/^at-google-/);
    expect(t.refreshToken).toMatch(/^rt-google-/);
    expect(t.expiresAt).toBeGreaterThan(Date.now() + 3_000_000);
    expect(fake.state.tokenCalls[0]?.form).toMatchObject({
      grant_type: "authorization_code",
      code_verifier: "v",
      redirect_uri: "https://x/cb",
      client_secret: "g-secret",
    });
  });

  it("Microsoft token endpoint is under the office's directory", async () => {
    await exchangeCode(microsoft, { code: "good-code-2", verifier: "v", redirectUri: "r" }, e);
    expect(fake.state.tokenCalls[0]?.directory).toBe(microsoft.directoryId);
  });

  it("maps provider errors to a readable message", async () => {
    fake.state.apps.google = { clientId: "g-client", clientSecret: "other" };
    await expect(exchangeCode(google, { code: "good-code", verifier: "v", redirectUri: "r" }, e)).rejects.toThrow(
      /Google refused the sign-in: The client secret is wrong/,
    );
    fake.state.apps = {};
    await expect(exchangeCode(microsoft, { code: "nope", verifier: "v", redirectUri: "r" }, e)).rejects.toThrow(
      /Microsoft refused the sign-in: Bad authorization code/,
    );
  });

  it("Google refresh keeps the old refresh token; Microsoft rotates it", async () => {
    const g = await exchangeCode(google, { code: "good-code", verifier: "v", redirectUri: "r" }, e);
    const g2 = await refreshTokens(google, g.refreshToken!, e);
    expect(g2.refreshToken).toBe(g.refreshToken);
    expect(g2.accessToken).not.toBe(g.accessToken);
    const m = await exchangeCode(microsoft, { code: "good-code", verifier: "v", redirectUri: "r" }, e);
    const m2 = await refreshTokens(microsoft, m.refreshToken!, e);
    expect(m2.refreshToken).not.toBe(m.refreshToken);
  });
});

describe("TokenSource", () => {
  it("uses the token while valid, refreshes and persists when it is about to expire", async () => {
    const first = await exchangeCode(google, { code: "good-code", verifier: "v", redirectUri: "r" }, e);
    const saved: OAuthTokens[] = [];
    const ts = new TokenSource(first, google, async (t) => void saved.push(t), e);
    expect(await ts.get()).toBe(first.accessToken);
    expect(saved).toHaveLength(0);

    const stale = { ...first, expiresAt: Date.now() + 30_000 };
    const ts2 = new TokenSource(stale, google, async (t) => void saved.push(t), e);
    const fresh = await ts2.get();
    expect(fresh).not.toBe(first.accessToken);
    expect(saved).toHaveLength(1);
    expect(saved[0]?.accessToken).toBe(fresh);
    expect(fake.state.tokenCalls.at(-1)?.form.grant_type).toBe("refresh_token");
    // An API call with the refreshed token succeeds.
    const r = await apiCall(ts2, "GET", `${e.googleApi}/gmail/v1/users/me/labels`);
    expect(r.labels.length).toBeGreaterThan(0);
  });

  it("without a refresh token an expired sign-in asks to connect again", async () => {
    const ts = new TokenSource({ accessToken: "x", expiresAt: 0 }, google, async () => {}, e);
    await expect(ts.get()).rejects.toThrow(/connect again/);
  });

  it("apiCall turns API errors into errors carrying the provider's message", async () => {
    const ts = new TokenSource(
      { accessToken: "unknown", expiresAt: Date.now() + 3_600_000 },
      google,
      async () => {},
      e,
    );
    await expect(apiCall(ts, "GET", `${e.googleApi}/gmail/v1/users/me/labels`)).rejects.toThrow(
      /HTTP 401 .*Access token is missing or expired/,
    );
  });
});
