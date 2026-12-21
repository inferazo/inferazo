import { createSign, generateKeyPairSync } from "node:crypto";
import { seal } from "@inferazo/gateway";
import { describe, expect, it } from "vitest";
import {
  type ChatTarget,
  chatBinding,
  chatConfig,
  httpChatSender,
  slackApprovalBlocks,
  slackSignature,
  slackText,
  splitText,
  teamsApprovalCard,
  teamsServiceUrlAllowed,
  teamsText,
  telegramApprovalMarkup,
  telegramDecision,
  telegramText,
  verifyBotFrameworkJwt,
  verifySlack,
  verifyTelegram,
  verifyWhatsApp,
  whatsappApproval,
  whatsappSignature,
  whatsappWindowOpen,
} from "../src/chat";

describe("Slack request signatures", () => {
  const secret = "8f742231b10e8888abcd99yyyzzz85a5";
  const body = "token=x&payload=%7B%7D";
  const now = 1_800_000_000_000;
  const ts = String(now / 1000);
  it("accepts Slack's v0 signature and nothing else", () => {
    const sig = slackSignature(secret, ts, body);
    expect(sig).toMatch(/^v0=[0-9a-f]{64}$/);
    expect(verifySlack(secret, ts, sig, body, now)).toBe(true);
    expect(verifySlack(secret, ts, sig, `${body}x`, now)).toBe(false);
    expect(verifySlack("other", ts, sig, body, now)).toBe(false);
    expect(verifySlack(secret, ts, sig, body, now + 6 * 60_000)).toBe(false);
    expect(verifySlack(secret, null, sig, body, now)).toBe(false);
    expect(verifySlack("", ts, sig, body, now)).toBe(false);
  });
});

describe("message text", () => {
  it("Slack: the bot's own mention goes, links and entities are made readable", () => {
    expect(slackText("<@UBOT> what is <@U2>'s &lt;due&gt; date? <https://x.example|the file>", "UBOT")).toBe(
      "what is @U2's <due> date? the file (https://x.example)",
    );
  });
  it("Teams: <at> mentions and markup go", () => {
    expect(teamsText("<at>Clerk</at>&nbsp;summarise <b>this</b> &amp; that")).toBe("summarise this & that");
  });
});

describe("settings and cards", () => {
  it("chatConfig keeps known fields and de-duplicates approvers", () => {
    const c = chatConfig({ appId: " a ", approvers: ["U1", "U1", " U2 ", 3], socketMode: "yes", extra: 1 });
    expect(c).toEqual({
      appId: "a",
      msTenantId: undefined,
      teamId: undefined,
      botUserId: undefined,
      socketMode: false,
      approvers: ["U1", "U2"],
      defaultBotId: undefined,
      phoneNumberId: undefined,
      templateName: undefined,
      templateLang: undefined,
      botId: undefined,
      botUsername: undefined,
      polling: false,
    });
  });
  it("approval buttons carry only the approval id", () => {
    const a = { id: "11111111-1111-1111-1111-111111111111", botName: "Clerk", tool: "mail.send", summary: "Send <x>" };
    const blocks = slackApprovalBlocks(a);
    expect(JSON.stringify(blocks)).toContain("Send &lt;x&gt;");
    expect((blocks[1] as any).elements.map((e: any) => [e.action_id, e.value])).toEqual([
      ["iz_approve", a.id],
      ["iz_reject", a.id],
    ]);
    const card = teamsApprovalCard(a);
    expect(card.content.actions.map((x) => x.data)).toEqual([
      { iz: "approve", approvalId: a.id },
      { iz: "reject", approvalId: a.id },
    ]);
  });
  it("Teams replies only go to Microsoft's Bot Framework hosts", () => {
    expect(teamsServiceUrlAllowed("https://smba.trafficmanager.net/emea/")).toBe(true);
    expect(teamsServiceUrlAllowed("https://europe.webchat.botframework.com/")).toBe(true);
    expect(teamsServiceUrlAllowed("http://smba.trafficmanager.net/emea/")).toBe(false);
    expect(teamsServiceUrlAllowed("https://evil.example/botframework.com")).toBe(false);
    expect(teamsServiceUrlAllowed("https://botframework.com.evil.example/")).toBe(false);
    expect(teamsServiceUrlAllowed("http://127.0.0.1:9/", ["127.0.0.1:9"])).toBe(true);
  });
});

describe("Bot Framework JWT", () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...(publicKey.export({ format: "jwk" }) as object), kid: "k1", endorsements: ["msteams"] };
  const openIdUrl = "https://openid.test/config";
  const f = (async (u: string) =>
    new Response(
      JSON.stringify(u === openIdUrl ? { jwks_uri: "https://openid.test/keys" } : { keys: [jwk] }),
    )) as unknown as typeof fetch;
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const now = Date.now();
  const sign = (claims: Record<string, unknown>, kid = "k1", key = privateKey) => {
    const h = b64({ alg: "RS256", kid, typ: "JWT" });
    const p = b64(claims);
    const s = createSign("RSA-SHA256").update(`${h}.${p}`).sign(key).toString("base64url");
    return `Bearer ${h}.${p}.${s}`;
  };
  const good = {
    iss: "https://api.botframework.com",
    aud: "app-1",
    exp: Math.floor(now / 1000) + 600,
    nbf: Math.floor(now / 1000) - 10,
    serviceurl: "https://smba.trafficmanager.net/emea/",
  };
  const check = { appId: "app-1", serviceUrl: good.serviceurl, channelId: "msteams", openIdUrl, fetch: f, now };
  it("accepts a token signed by the published key for this app and service URL", async () => {
    expect(await verifyBotFrameworkJwt(sign(good), check)).toBeNull();
  });
  it("refuses another audience, issuer, service URL, channel, an expired token, another key or no token", async () => {
    expect(await verifyBotFrameworkJwt(sign({ ...good, aud: "app-2" }), check)).toBe("wrong audience");
    expect(await verifyBotFrameworkJwt(sign({ ...good, iss: "https://evil" }), check)).toBe("wrong issuer");
    expect(await verifyBotFrameworkJwt(sign({ ...good, serviceurl: "https://evil/" }), check)).toBe(
      "service URL does not match",
    );
    expect(await verifyBotFrameworkJwt(sign(good), { ...check, channelId: "webchat" })).toMatch(/endorsed/);
    expect(await verifyBotFrameworkJwt(sign({ ...good, exp: Math.floor(now / 1000) - 600 }), check)).toBe("expired");
    const other = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
    expect(await verifyBotFrameworkJwt(sign(good, "k1", other), check)).toBe("bad signature");
    expect(await verifyBotFrameworkJwt(sign(good, "nope"), check)).toBe("unknown key");
    expect(await verifyBotFrameworkJwt(null, check)).toBe("no token");
  });
});

describe("WhatsApp", () => {
  it("accepts Meta's X-Hub-Signature-256 and nothing else", () => {
    const body = '{"object":"whatsapp_business_account"}';
    const sig = whatsappSignature("app-secret", body);
    expect(sig).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(verifyWhatsApp("app-secret", sig, body)).toBe(true);
    expect(verifyWhatsApp("app-secret", sig, `${body} `)).toBe(false);
    expect(verifyWhatsApp("other", sig, body)).toBe(false);
    expect(verifyWhatsApp("app-secret", null, body)).toBe(false);
    expect(verifyWhatsApp("", sig, body)).toBe(false);
  });
  it("the 24-hour window runs from the person's last message", () => {
    const now = 1_800_000_000_000;
    expect(whatsappWindowOpen(String(now - 23 * 3600_000), now)).toBe(true);
    expect(whatsappWindowOpen(String(now - 25 * 3600_000), now)).toBe(false);
    expect(whatsappWindowOpen(undefined, now)).toBe(false);
    expect(whatsappWindowOpen("yesterday", now)).toBe(false);
  });
  it("approval buttons carry only the approval id", () => {
    const m = whatsappApproval("254700000001", {
      id: "0b0c8f1e-1111-4222-8333-444455556666",
      botName: "Clerk",
      tool: "x",
      summary: "Send the invoice",
    });
    expect(m.interactive.action.buttons.map((b) => b.reply.id)).toEqual([
      "iz:approve:0b0c8f1e-1111-4222-8333-444455556666",
      "iz:reject:0b0c8f1e-1111-4222-8333-444455556666",
    ]);
  });
  it("long answers are split under 4096 characters at line ends", () => {
    const parts = splitText(`${"a".repeat(3000)}\n${"b".repeat(3000)}`);
    expect(parts).toEqual(["a".repeat(3000), "b".repeat(3000)]);
    expect(splitText("x".repeat(9000)).every((p) => p.length <= 4096)).toBe(true);
  });

  const key = Buffer.alloc(32, 7);
  const target = (lastInbound: string, templateName?: string): ChatTarget => ({
    connection: {
      id: "c1",
      tenantId: "t1",
      provider: "whatsapp",
      config: chatConfig({ phoneNumberId: "12345", templateName, approvers: [] }),
      secretEnc: seal({ accessToken: "tok", appSecret: "s", verifyToken: "v" }, key, chatBinding("t1", "c1")),
    },
    thread: { to: "254700000001", lastInbound },
  });
  it("inside the window sends text; outside, the template or nothing", async () => {
    const sent: any[] = [];
    const f = (async (_u: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    const s = httpChatSender({ key, fetch: f, whatsappApi: "http://wa.test" });
    await s.text(target(String(Date.now())), "hi");
    expect(sent[0]).toMatchObject({ type: "text", text: { body: "hi" } });
    await expect(s.text(target(String(Date.now() - 2 * WEEK)), "late")).rejects.toThrow(/24-hour window/);
    await s.text(target(String(Date.now() - 2 * WEEK), "answer_ready"), "late");
    expect(sent[1]).toMatchObject({
      type: "template",
      template: { name: "answer_ready", language: { code: "en_US" } },
    });
    expect(sent).toHaveLength(2);
  });
});
const WEEK = 7 * 24 * 3600_000;

describe("Telegram", () => {
  it("the webhook secret token must match exactly", () => {
    expect(verifyTelegram("s3cret-token-0123456789", "s3cret-token-0123456789")).toBe(true);
    expect(verifyTelegram("s3cret-token-0123456789", "s3cret-token-012345678")).toBe(false);
    expect(verifyTelegram("s3cret-token-0123456789", null)).toBe(false);
    expect(verifyTelegram("", "")).toBe(false);
  });
  it("commands and the bot's own mention are removed", () => {
    expect(telegramText("/ask@kiln_bot what is due?", "kiln_bot")).toBe("what is due?");
    expect(telegramText("@kiln_bot  what is due?", "kiln_bot")).toBe("what is due?");
    expect(telegramText("ask @someone_else", "kiln_bot")).toBe("ask @someone_else");
  });
  it("button data is short and decoded strictly", () => {
    const id = "0b0c8f1e-1111-4222-8333-444455556666";
    const kb = telegramApprovalMarkup({ id, botName: "Clerk", tool: "x", summary: "y" });
    const data = kb.inline_keyboard[0]!.map((b) => b.callback_data);
    expect(data.every((d) => Buffer.byteLength(d) <= 64)).toBe(true);
    expect(telegramDecision(data[0])).toEqual({ decision: "approve", id });
    expect(telegramDecision(data[1])).toEqual({ decision: "reject", id });
    expect(telegramDecision("iz:a:not-an-id")).toBeNull();
    expect(telegramDecision(undefined)).toBeNull();
  });
});
