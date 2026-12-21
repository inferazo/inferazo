import { createSign, generateKeyPairSync } from "node:crypto";
import http from "node:http";
import { type WebSocket, WebSocketServer } from "ws";

/**
 * Stand-in for Slack's Web API (chat.postMessage, apps.connections.open, response_url, a Socket Mode socket) and
 * Microsoft's Bot Framework (OpenID metadata, signing keys, the token endpoint, a channel service URL). No real
 * accounts. Tests read what was sent with GET /__requests, sign Bot Framework JWTs with POST /__sign, and push
 * Socket Mode envelopes with POST /__socket.
 *
 * Also WhatsApp's Cloud API (POST /wa/<phone number id>/messages, token "wa-test-token") and Telegram's Bot API
 * (/tg/bot<token>/<method>, token "123456789:telegram-test-token-0123456789abcdef"); updates for getUpdates are queued
 * with POST /__tg_updates.
 *
 * Also Microsoft's sign-in and Graph for Teams transcripts (/ms/<directory>/oauth2/v2.0/token, client secret
 * "graph-test-secret"; /graph/users/<organiser>/onlineMeetings…): ann@contoso.example organised three meetings, one
 * with a transcript ("…/with-transcript"), one with only a recording ("…/recording-only", the bytes given to
 * startFakeChat) and one with neither ("…/nothing-yet"); carol@contoso.example is outside the access policy (403).
 */
export const FAKE_VTT = `WEBVTT

00:00:01.000 --> 00:00:04.500
<v Ann Organiser>Welcome. The kiln lease renewal is due on the 14th of March.</v>

00:00:05.000 --> 00:00:07.000
<v Ann Organiser>Bob, can you call the landlord?</v>

00:00:07.500 --> 00:00:11.000
<v Bob Guest>Yes, I will call the landlord by Friday and ask for 90 days notice.</v>
`;

export async function startFakeChat(recording?: Buffer): Promise<{ url: string; close: () => Promise<void> }> {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = {
    ...(publicKey.export({ format: "jwk" }) as object),
    kid: "fake-bf-1",
    use: "sig",
    endorsements: ["msteams"],
  };
  const requests: { path: string; auth: string; body: any }[] = [];
  const sockets = new Set<WebSocket>();
  const acks: string[] = [];
  let ts = 1_700_000_000;
  const tgQueue: { update_id: number }[] = [];
  let tgWebhook: Record<string, unknown> | null = null;
  const TG_TOKEN = "123456789:telegram-test-token-0123456789abcdef";
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    let body: any = raw;
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch {
      body = Object.fromEntries(new URLSearchParams(raw));
    }
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const send = (code: number, b: unknown) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(b));
    };
    const p = (req.url ?? "/").split("?")[0]!;
    if (p.startsWith("/ms/")) {
      requests.push({ path: p, auth: "", body: { ...body, client_secret: body.client_secret ? "(sent)" : "" } });
      if (body.client_secret !== "graph-test-secret" || body.grant_type !== "client_credentials")
        return send(401, {
          error: "invalid_client",
          error_description: "AADSTS7000215: Invalid client secret provided.",
        });
      return send(200, { token_type: "Bearer", expires_in: 3600, access_token: "graph-app-token" });
    }
    if (p.startsWith("/graph/")) {
      requests.push({ path: req.url ?? p, auth: String(req.headers.authorization ?? ""), body: {} });
      if (req.headers.authorization !== "Bearer graph-app-token")
        return send(401, { error: { code: "InvalidAuthenticationToken" } });
      const m =
        /^\/graph\/users\/([^/]+)\/onlineMeetings(?:\/([^/]+)\/(transcripts|recordings)(?:\/([^/]+)\/content)?)?$/.exec(
          p,
        );
      if (!m) return send(404, { error: { code: "NotFound" } });
      const who = decodeURIComponent(m[1]!);
      if (who === "carol@contoso.example")
        return send(403, { error: { code: "Forbidden", message: "No application access policy found for this app." } });
      if (who !== "ann@contoso.example") return send(404, { error: { code: "NotFound" } });
      if (!m[2]) {
        const filter = new URL(req.url ?? "", base).searchParams.get("$filter") ?? "";
        const url = /^JoinWebUrl eq '(.*)'$/.exec(filter)?.[1] ?? "";
        const id = ["with-transcript", "recording-only", "nothing-yet"].find((k) => url.endsWith(`/${k}`));
        return send(200, { value: id ? [{ id: `MSo${id}`, subject: "Kiln lease review", joinWebUrl: url }] : [] });
      }
      const kind = decodeURIComponent(m[2]!).slice(3);
      if (!m[4]) {
        const has =
          (m[3] === "transcripts" && kind === "with-transcript") ||
          (m[3] === "recordings" && kind === "recording-only");
        return send(200, {
          value: has
            ? [
                { id: "old", createdDateTime: "2026-12-01T09:00:00Z" },
                { id: "new", createdDateTime: "2026-12-15T09:00:00Z" },
              ]
            : [],
        });
      }
      if (m[4] !== "new") return send(404, { error: { code: "NotFound" } });
      if (m[3] === "transcripts") {
        res.writeHead(200, { "content-type": "text/vtt" });
        return res.end(FAKE_VTT);
      }
      res.writeHead(200, { "content-type": "video/mp4" });
      return res.end(recording ?? Buffer.alloc(0));
    }
    if (p === "/__requests") {
      if (req.method === "DELETE") requests.length = 0;
      return send(200, req.method === "DELETE" ? {} : { requests, acks });
    }
    if (p === "/__sign") {
      const h = Buffer.from(JSON.stringify({ alg: "RS256", kid: body.kid ?? jwk.kid, typ: "JWT" })).toString(
        "base64url",
      );
      const c = Buffer.from(JSON.stringify(body.claims)).toString("base64url");
      const s = createSign("RSA-SHA256").update(`${h}.${c}`).sign(privateKey).toString("base64url");
      return send(200, { token: `${h}.${c}.${s}` });
    }
    if (p === "/__socket") {
      for (const ws of sockets) ws.send(JSON.stringify(body));
      return send(200, { sockets: sockets.size });
    }
    if (p === "/__tg_updates") {
      if (req.method === "POST") tgQueue.push(...(body.updates ?? []));
      return send(200, { queued: tgQueue.length, webhook: tgWebhook });
    }
    if (p.startsWith("/tg/bot")) {
      const [tok, method] = p.slice("/tg/bot".length).split("/");
      if (tok !== TG_TOKEN) return send(401, { ok: false, description: "Unauthorized" });
      if (method === "getUpdates") {
        const off = Number(body.offset ?? 0);
        for (let i = 0; i < 20 && !tgQueue.some((u) => u.update_id >= off); i++)
          await new Promise((r) => setTimeout(r, 50));
        return send(200, { ok: true, result: tgQueue.filter((u) => u.update_id >= off) });
      }
      if (method === "getMe")
        return send(200, { ok: true, result: { id: 123456789, is_bot: true, username: "kiln_clerk_bot" } });
      requests.push({ path: `/tg/${method}`, auth: "", body });
      if (method === "setWebhook") tgWebhook = body;
      if (method === "deleteWebhook") tgWebhook = null;
      return send(200, { ok: true, result: method === "sendMessage" ? { message_id: ++ts } : true });
    }
    if (p === "/bf/openid") return send(200, { issuer: "https://api.botframework.com", jwks_uri: `${base}/bf/keys` });
    if (p === "/bf/keys") return send(200, { keys: [jwk] });
    requests.push({ path: p, auth: String(req.headers.authorization ?? ""), body });
    if (p.startsWith("/bf/token/")) {
      if (body.client_secret !== "teams-app-password") return send(401, { error: "invalid_client" });
      return send(200, { access_token: "bf-access-token", expires_in: 3600 });
    }
    if (p.startsWith("/bf/service/v3/conversations/")) {
      if (req.headers.authorization !== "Bearer bf-access-token") return send(401, {});
      return send(200, { id: `reply-${requests.length}` });
    }
    if (p === "/slack/chat.postMessage") {
      if (req.headers.authorization !== "Bearer xoxb-test-bot-token")
        return send(200, { ok: false, error: "invalid_auth" });
      return send(200, { ok: true, ts: String(++ts) });
    }
    if (p === "/slack/chat.postEphemeral") {
      if (req.headers.authorization !== "Bearer xoxb-test-bot-token")
        return send(200, { ok: false, error: "invalid_auth" });
      return send(200, { ok: true, message_ts: String(++ts) });
    }
    // GitHub's REST API for a GitHub App (installation lookup, installation token, issues and comments).
    if (p === "/gh/repos/acme/site/installation") {
      if (!String(req.headers.authorization ?? "").startsWith("Bearer ey")) return send(401, { message: "Bad JWT" });
      return send(200, { id: 77 });
    }
    if (p === "/gh/app/installations/77/access_tokens") {
      if (!String(req.headers.authorization ?? "").startsWith("Bearer ey")) return send(401, { message: "Bad JWT" });
      return send(201, { token: "ghs_fake_installation", expires_at: new Date(Date.now() + 3600e3).toISOString() });
    }
    if (p.startsWith("/gh/")) {
      if (req.headers.authorization !== "token ghs_fake_installation") return send(401, { message: "Bad credentials" });
      if (p === "/gh/repos/acme/site/issues/7")
        return send(200, { title: "Footer link is broken", body: "It 404s", state: "open", user: { login: "dana" } });
      if (p === "/gh/repos/acme/site/issues/7/comments" && req.method === "GET")
        return send(200, [
          { user: { login: "dana" }, body: "@acme-office-bot can you look?", created_at: "2026-12-18" },
        ]);
      if (p === "/gh/repos/acme/site/issues/7/comments")
        return send(201, { html_url: "https://github.example/acme/site/issues/7#issuecomment-1" });
      return send(404, { message: "Not Found" });
    }
    if (p === "/slack/apps.connections.open") {
      if (req.headers.authorization !== "Bearer xapp-test-app-token")
        return send(200, { ok: false, error: "invalid_auth" });
      return send(200, { ok: true, url: `${base.replace("http", "ws")}/slack/socket` });
    }
    if (p.startsWith("/slack/response/")) return send(200, { ok: true });
    if (/^\/wa\/\d+\/messages$/.test(p)) {
      if (req.headers.authorization !== "Bearer wa-test-token")
        return send(401, { error: { message: "Invalid OAuth access token" } });
      return send(200, { messaging_product: "whatsapp", messages: [{ id: `wamid.${++ts}` }] });
    }
    send(404, { error: "not found" });
  });
  const wss = new WebSocketServer({ server, path: "/slack/socket" });
  wss.on("connection", (ws) => {
    sockets.add(ws);
    ws.send(JSON.stringify({ type: "hello" }));
    ws.on("message", (m) => {
      try {
        const j = JSON.parse(String(m));
        if (j.envelope_id) acks.push(j.envelope_id);
      } catch {}
    });
    ws.on("close", () => sockets.delete(ws));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  return {
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    close: async () => {
      for (const ws of sockets) ws.terminate();
      wss.close();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}
