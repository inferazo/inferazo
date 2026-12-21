import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import {
  encrypt,
  endpoints,
  masterKey,
  masterPasswordHash,
  stretch,
  symKey,
} from "../../apps/web/lib/server/password-managers/bitwarden";

/**
 * Test helper: fills a local Vaultwarden (vaultwarden/server, a separate container; never a real account) the way a
 * Bitwarden client would: registers an account with a client-side-encrypted user key, signs in with the master
 * password hash, saves login items encrypted with the user key, and creates the account's personal API key.
 */
export interface SeededVault {
  serverUrl: string;
  email: string;
  masterPassword: string;
  clientId: string;
  clientSecret: string;
  items: Record<string, string>;
}

async function j(r: Response, what: string) {
  const t = await r.text();
  if (!r.ok) throw new Error(`${what}: ${r.status} ${t.slice(0, 300)}`);
  return t ? JSON.parse(t) : {};
}

export async function seedVaultwarden(
  serverUrl: string,
  logins: { name: string; username: string; password: string; uri?: string }[],
): Promise<SeededVault> {
  const ep = endpoints(serverUrl);
  const email = `it-${randomBytes(4).toString("hex")}@vault.test`;
  const masterPassword = `Correct horse ${randomBytes(6).toString("hex")}`;
  const kdf = { kdf: 0, iterations: 600000 };
  const mk = masterKey(masterPassword, email, kdf);
  const hash = masterPasswordHash(mk, masterPassword);
  const userKeyBytes = randomBytes(64);
  const userKey = symKey(userKeyBytes);
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pub = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const priv = encrypt(privateKey.export({ type: "pkcs8", format: "der" }), userKey);
  // Vaultwarden 1.3x: without mail set up, the verification step answers with the token itself
  const verify = await fetch(`${ep.identity}/accounts/register/send-verification-email`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, name: "Integration test", receiveMarketingEmails: false }),
  });
  const token = (await verify.text()).replace(/^"|"$/g, "");
  if (!verify.ok) throw new Error(`verify: ${verify.status}`);
  await j(
    await fetch(`${ep.identity}/accounts/register/finish`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email,
        emailVerificationToken: token,
        masterPasswordHash: hash,
        masterPasswordHint: null,
        userSymmetricKey: encrypt(userKeyBytes, stretch(mk)),
        userAsymmetricKeys: { publicKey: pub, encryptedPrivateKey: priv },
        kdf: 0,
        kdfIterations: kdf.iterations,
      }),
    }),
    "register",
  );
  const device = randomUUID();
  const tok = await j(
    await fetch(`${ep.identity}/connect/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "password",
        username: email,
        password: hash,
        scope: "api offline_access",
        client_id: "web",
        deviceType: "10",
        deviceIdentifier: device,
        deviceName: "it",
      }).toString(),
    }),
    "sign in",
  );
  const auth = { authorization: `Bearer ${tok.access_token}`, "content-type": "application/json" };
  const profile = await j(await fetch(`${ep.api}/accounts/profile`, { headers: auth }), "profile");
  const userId = profile.id ?? profile.Id;
  const items: Record<string, string> = {};
  for (const l of logins) {
    const c = await j(
      await fetch(`${ep.api}/ciphers`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          type: 1,
          name: encrypt(l.name, userKey),
          notes: null,
          favorite: false,
          organizationId: null,
          folderId: null,
          encryptedFor: userId,
          login: {
            username: encrypt(l.username, userKey),
            password: encrypt(l.password, userKey),
            uris: l.uri ? [{ uri: encrypt(l.uri, userKey), match: null }] : [],
          },
        }),
      }),
      "save item",
    );
    items[l.name] = c.id ?? c.Id;
  }
  const key = await j(
    await fetch(`${ep.api}/accounts/api-key`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ masterPasswordHash: hash }),
    }),
    "api key",
  );
  return {
    serverUrl,
    email,
    masterPassword,
    clientId: `user.${userId}`,
    clientSecret: key.apiKey ?? key.ApiKey,
    items,
  };
}
