import { constants, generateKeyPairSync, publicEncrypt, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { checkItemRef, fetchLogin } from "../lib/server/password-managers";
import {
  bitwardenLogin,
  decrypt,
  encrypt,
  endpoints,
  masterKey,
  stretch,
  symKey,
} from "../lib/server/password-managers/bitwarden";
import { onePasswordLogin, parseOnePasswordRef } from "../lib/server/password-managers/onepassword";

const json = (v: unknown, status = 200) =>
  new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });

/** A fake Bitwarden server built with the same primitives: personal and organisation items, PascalCase answers. */
function fakeBitwarden(
  password: string,
  kdf: { Kdf: number; KdfIterations: number; KdfMemory?: number; KdfParallelism?: number },
) {
  const email = "Bots@Example.org";
  const mk = masterKey(password, email, {
    kdf: kdf.Kdf,
    iterations: kdf.KdfIterations,
    memory: kdf.KdfMemory,
    parallelism: kdf.KdfParallelism,
  });
  const userKeyBytes = randomBytes(64);
  const userKey = symKey(userKeyBytes);
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const orgKeyBytes = randomBytes(64);
  const orgKey = symKey(orgKeyBytes);
  const itemKeyBytes = randomBytes(64);
  const calls: string[] = [];
  const ciphers: Record<string, unknown> = {
    "11111111-1111-4111-8111-111111111111": {
      Id: "11111111-1111-4111-8111-111111111111",
      OrganizationId: null,
      Login: { Username: encrypt("mary", userKey), Password: encrypt("pw-personal", userKey) },
    },
    "22222222-2222-4222-8222-222222222222": {
      id: "22222222-2222-4222-8222-222222222222",
      organizationId: "org-1",
      key: encrypt(itemKeyBytes, orgKey),
      login: { username: encrypt("team", symKey(itemKeyBytes)), password: encrypt("pw-org", symKey(itemKeyBytes)) },
    },
    "33333333-3333-4333-8333-333333333333": { id: "x", organizationId: null, card: {} },
  };
  const f = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    calls.push(`${init?.method ?? "GET"} ${u}`);
    if (u.endsWith("/identity/connect/token")) {
      const body = new URLSearchParams(String(init?.body));
      if (body.get("client_secret") !== "secret") return json({ error: "invalid_client" }, 400);
      expect(body.get("grant_type")).toBe("client_credentials");
      return json({
        access_token: "at",
        Key: encrypt(userKeyBytes, stretch(mk)),
        PrivateKey: encrypt(privateKey.export({ type: "pkcs8", format: "der" }), userKey),
        ...kdf,
      });
    }
    expect((init?.headers as Record<string, string> | undefined)?.authorization).toBe("Bearer at");
    if (u.endsWith("/api/accounts/profile"))
      return json({
        Email: email,
        Organizations: [
          {
            Id: "org-1",
            Key: `4.${publicEncrypt(
              { key: publicKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha1" },
              orgKeyBytes,
            ).toString("base64")}`,
          },
        ],
      });
    const m = /\/api\/ciphers\/(.+)$/.exec(u);
    if (m && ciphers[m[1]!]) return json(ciphers[m[1]!]);
    return json({}, 404);
  }) as typeof fetch;
  return { f, calls };
}

const src = (masterPassword: string) => ({
  kind: "bitwarden" as const,
  serverUrl: "https://vault.example.org/",
  clientId: "user.0f0f0f0f-0000-4000-8000-000000000000",
  clientSecret: "secret",
  masterPassword,
});

describe("Bitwarden client", () => {
  it("encrypted strings round-trip and a changed byte is refused", () => {
    const k = symKey(randomBytes(64));
    const e = encrypt("hello", k);
    expect(e).toMatch(/^2\./);
    expect(decrypt(e, k).toString()).toBe("hello");
    const [iv, ct, mac] = e.slice(2).split("|");
    const flipped = Buffer.from(ct!, "base64");
    flipped[0]! ^= 1;
    expect(() => decrypt(`2.${iv}|${flipped.toString("base64")}|${mac}`, k)).toThrow(/did not check out/);
    expect(() => decrypt("0.abc", k)).toThrow(/Unsupported/);
  });

  it("finds the API and identity addresses (self-hosted and Bitwarden's cloud)", () => {
    expect(endpoints("https://vault.example.org/")).toEqual({
      api: "https://vault.example.org/api",
      identity: "https://vault.example.org/identity",
    });
    expect(endpoints("https://vault.bitwarden.eu")).toEqual({
      api: "https://api.bitwarden.eu",
      identity: "https://identity.bitwarden.eu",
    });
    expect(() => endpoints("ftp://x")).toThrow();
  });

  it("reads personal and organisation items (PBKDF2), and says plainly when it cannot", async () => {
    const { f, calls } = fakeBitwarden("master pw", { Kdf: 0, KdfIterations: 5000 });
    expect(await bitwardenLogin(src("master pw"), "11111111-1111-4111-8111-111111111111", f)).toEqual({
      username: "mary",
      password: "pw-personal",
    });
    expect(await bitwardenLogin(src("master pw"), "22222222-2222-4222-8222-222222222222", f)).toEqual({
      username: "team",
      password: "pw-org",
    });
    // every read signs in again: nothing is kept between fills
    expect(calls.filter((c) => c.endsWith("/connect/token"))).toHaveLength(2);
    await expect(bitwardenLogin(src("wrong"), "11111111-1111-4111-8111-111111111111", f)).rejects.toThrow(
      /master password did not open/,
    );
    await expect(bitwardenLogin(src("master pw"), "33333333-3333-4333-8333-333333333333", f)).rejects.toThrow(
      /not a login/,
    );
    await expect(bitwardenLogin(src("master pw"), "44444444-4444-4444-8444-444444444444", f)).rejects.toThrow(
      /Bitwarden item failed \(404\)/,
    );
    await expect(
      bitwardenLogin({ ...src("master pw"), clientSecret: "no" }, "11111111-1111-4111-8111-111111111111", f),
    ).rejects.toThrow(/sign-in failed \(400\)/);
    await expect(bitwardenLogin(src("master pw"), "../../etc", f)).rejects.toThrow(/UUID/);
  });

  it("Argon2id accounts work too", async () => {
    const kdf = { Kdf: 1, KdfIterations: 2, KdfMemory: 16, KdfParallelism: 1 };
    const { f } = fakeBitwarden("argon pw", kdf);
    const got = await bitwardenLogin(src("argon pw"), "11111111-1111-4111-8111-111111111111", f);
    expect(got.password).toBe("pw-personal");
  });
});

describe("1Password Connect client", () => {
  const V = "a".repeat(26);
  const I = "b".repeat(26);
  const op = { kind: "1password" as const, connectUrl: "http://op-connect:8080/", token: "tok" };

  it("reads username and password by purpose, with the bearer token", async () => {
    const seen: string[] = [];
    const f = (async (url: string | URL, init?: RequestInit) => {
      seen.push(`${String(url)} ${(init?.headers as Record<string, string> | undefined)?.authorization}`);
      return json({
        fields: [
          { id: "notesPlain", purpose: "NOTES", value: "n" },
          { id: "u1", purpose: "USERNAME", value: "peter" },
          { id: "p1", purpose: "PASSWORD", value: "s3cret" },
        ],
      });
    }) as typeof fetch;
    expect(await onePasswordLogin(op, `${V}/${I}`, f)).toEqual({ username: "peter", password: "s3cret" });
    expect(seen).toEqual([`http://op-connect:8080/v1/vaults/${V}/items/${I} Bearer tok`]);
    expect(await fetchLogin(op, `${V}/${I}`, f)).toEqual({ username: "peter", password: "s3cret" });
  });

  it("refuses bad references, missing passwords and errors without echoing the server", async () => {
    expect(() => parseOnePasswordRef(`${V}`)).toThrow();
    expect(() => parseOnePasswordRef(`${V}/${I}/x`)).toThrow();
    expect(() => parseOnePasswordRef(`../${I}`)).toThrow();
    const none = (async () => json({ fields: [{ id: "username", value: "u" }] })) as unknown as typeof fetch;
    await expect(onePasswordLogin(op, `${V}/${I}`, none)).rejects.toThrow(/no password/);
    const denied = (async () => new Response("token tok is wrong", { status: 401 })) as unknown as typeof fetch;
    await expect(onePasswordLogin(op, `${V}/${I}`, denied)).rejects.toThrow(
      /^1Password Connect: the item could not be read \(401\)$/,
    );
  });

  it("checks item references before saving", () => {
    expect(checkItemRef("bitwarden", " 11111111-1111-4111-8111-11111111111A ")).toBe(
      "11111111-1111-4111-8111-11111111111a",
    );
    expect(() => checkItemRef("bitwarden", "x")).toThrow(/UUID/);
    expect(checkItemRef("1password", `${V}/${I}`)).toBe(`${V}/${I}`);
    expect(() => checkItemRef("1password", "x")).toThrow();
  });
});
