import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { type Client, fakeRequests, newTenant, signIn } from "./helpers";

/**
 * Backup models, the per-message model picker, undo, and the second-opinion checker (on-prem install). The main Ask
 * source is a model server that answers 503 (the fake's /broken path); this server's own model is the backup.
 */
const env = inject("onprem");
const fake = inject("fakeLlm");
const base = env.APP_URL as string;
const outbox = env.MAIL_OUTBOX_DIR as string;
let admin: Client;
let broken: string;
let empty: string;
let cloud: string;

async function askGeneral(c: Client, question: string, extra: Record<string, unknown> = {}, expect = 200) {
  return c.json("POST", "/api/ask", { question, mode: "general", ...extra }, expect);
}

describe("backup models and second opinion (on-prem)", () => {
  beforeAll(async () => {
    admin = await newTenant(base, outbox, "dana@harbor.example", "Harbor Legal").then(
      (t) => t.c,
      () => signIn(base, outbox, "dana@harbor.example"),
    );
    broken = (
      await admin.json(
        "POST",
        "/api/settings/model-sources",
        {
          kind: "local",
          name: "Broken box",
          baseUrl: `${fake}/broken/v1`,
          models: ["broken-model"],
          defaultModel: "broken-model",
        },
        201,
      )
    ).id;
    empty = (
      await admin.json(
        "POST",
        "/api/settings/model-sources",
        {
          kind: "local",
          name: "Empty box",
          baseUrl: `${fake}/empty/v1`,
          models: ["empty-model"],
          defaultModel: "empty-model",
        },
        201,
      )
    ).id;
    cloud = (
      await admin.json(
        "POST",
        "/api/settings/model-sources",
        {
          kind: "openrouter",
          name: "Office OpenRouter",
          apiKey: "office-key-not-real",
          models: ["qwen/qwen4-35b-a3b"],
          defaultModel: "qwen/qwen4-35b-a3b",
        },
        201,
      )
    ).id;
    await admin.json("PATCH", "/api/settings/tenant", { askSourceId: broken });
  });

  afterAll(async () => {
    // The on-prem install is shared with other files: put Ask back on this server's own model.
    await admin.json("PATCH", "/api/settings/tenant", { askSourceId: null });
    await admin.json("PATCH", "/api/settings/model-fallbacks", { use: "ask", fallbacks: [], checkerModel: null });
    for (const id of [broken, empty, cloud]) await admin.del(`/api/settings/model-sources/${id}`);
  });

  it("with no backup, a failing main model fails the question", async () => {
    const r = await admin.post("/api/ask", { question: "Hello there", mode: "general" });
    expect(r.status).toBe(424); // the 502 goes out as 424 (Cloudflare hides 502s: lib/server/http.ts)
  });

  it("lists only models the use allows: OpenRouter appears only once allowed for the use", async () => {
    const s = await admin.json("GET", "/api/settings/model-fallbacks");
    const ask = s.uses.find((u: any) => u.use === "ask");
    const ids = ask.options.map((o: any) => o.id);
    expect(ids).toContain("builtin::local-qwen");
    expect(ids).toContain(`${broken}::broken-model`);
    expect(ids.some((id: string) => id.startsWith(cloud))).toBe(false);
    // Saving the cloud model as a backup is refused while OpenRouter is not allowed for Ask.
    const r = await admin.patch("/api/settings/model-fallbacks", {
      use: "ask",
      fallbacks: [`${cloud}::qwen/qwen4-35b-a3b`],
    });
    expect(r.status).toBe(400);
    // The model picker offers the same list to everyone.
    const pick = await admin.json("GET", "/api/models?use=ask");
    expect(pick.options.some((o: any) => o.id.startsWith(cloud))).toBe(false);
    expect(pick.current).toBe(`${broken}::broken-model`);
  });

  it("a 503 then an empty answer fall through to the next backup; the answer says which model replied", async () => {
    await admin.json("PATCH", "/api/settings/model-fallbacks", {
      use: "ask",
      fallbacks: [`${empty}::empty-model`, "builtin::local-qwen"],
    });
    await fetch(`${fake}/__reset`);
    const r = await askGeneral(admin, "What is a lease?");
    expect(r.message.model).toBe("local-qwen");
    expect(r.message.content).toMatch(/You asked/);
    expect(r.message.fallbackNote).toMatch(/backup model local-qwen/);
    expect(r.message.fallbackNote).toMatch(/broken-model had a server error/);
    expect(r.message.fallbackNote).toMatch(/empty-model gave an empty answer/);
    const models = (await fakeRequests(fake)).map((q) => q.body.model);
    expect(models).toEqual(["empty-model", "local-qwen"]);
    const chat = await admin.json("GET", `/api/chats/${r.chatId}`);
    expect(chat.messages.at(-1).fallbackNote).toMatch(/backup model local-qwen/);
    const log = (await admin.json("GET", "/api/activity")).activity as any[];
    expect(log.filter((l) => l.action === "model.fallback").length).toBeGreaterThanOrEqual(2);
  });

  it("streams too: the backup's answer replaces whatever the failed model began", async () => {
    const res = await admin.post("/api/ask", { question: "Streamed question", mode: "general", stream: true });
    const text = await res.text();
    const done = /event: done\ndata: (.*)\n/.exec(text);
    expect(done).not.toBeNull();
    const out = JSON.parse(done![1]!);
    expect(out.message.model).toBe("local-qwen");
    expect(out.message.content).toMatch(/Streamed question/);
  });

  it("a person can pick a model for one message, but only one the use allows", async () => {
    await admin.json("PATCH", "/api/settings/model-fallbacks", { use: "ask", fallbacks: [] });
    const r = await askGeneral(admin, "Pick a model", { model: "builtin::local-qwen" });
    expect(r.message.model).toBe("local-qwen");
    expect(r.message.fallbackNote).toBeNull();
    const bad = await admin.post("/api/ask", {
      question: "Use the cloud",
      mode: "general",
      model: `${cloud}::qwen/qwen4-35b-a3b`,
    });
    expect(bad.status).toBe(400);
    expect((await bad.json()).code).toBe("model_not_allowed");
  });

  it("on-prem never falls back to a cloud source unless allowed for the use", async () => {
    // Allowed for email only: still not a choice for Ask.
    await admin.json("PATCH", `/api/settings/model-sources/${cloud}`, { allowedUses: ["email"] });
    const pick = await admin.json("GET", "/api/models?use=ask");
    expect(pick.options.some((o: any) => o.id.startsWith(cloud))).toBe(false);
    // Allowed for Ask: now it can be a backup, and it is listed as a cloud model.
    await admin.json("PATCH", `/api/settings/model-sources/${cloud}`, { allowedUses: ["email", "ask"] });
    await admin.json("PATCH", "/api/settings/model-fallbacks", {
      use: "ask",
      fallbacks: [`${cloud}::qwen/qwen4-35b-a3b`],
    });
    const s = await admin.json("GET", "/api/settings/model-fallbacks");
    expect(s.uses.find((u: any) => u.use === "ask").fallbacks).toEqual([`${cloud}::qwen/qwen4-35b-a3b`]);
    // Switching the permission off drops it from the chain at call time (the saved list is not trusted).
    await admin.json("PATCH", `/api/settings/model-sources/${cloud}`, { allowedUses: [] });
    await fetch(`${fake}/__reset`);
    const r = await admin.post("/api/ask", { question: "No cloud please", mode: "general" });
    expect(r.status).toBe(424); // the 502 goes out as 424 (Cloudflare hides 502s: lib/server/http.ts)
    expect((await fakeRequests(fake)).some((q) => q.body.model === "qwen/qwen4-35b-a3b")).toBe(false);
    await admin.json("PATCH", "/api/settings/model-fallbacks", { use: "ask", fallbacks: [] });
  });

  it("undo removes the last exchange and the memories proposed from it; the question comes back", async () => {
    await admin.json("PATCH", "/api/settings/tenant", { askSourceId: null });
    await admin.json("PATCH", "/api/memory", { remember: true });
    const first = await askGeneral(admin, "First question");
    const chatId = first.chatId as string;
    await askGeneral(admin, "Please always answer in bullet points", { chatId });
    // Memories are learned after the answer, without waiting: give it a moment.
    let mems: any[] = [];
    for (let i = 0; i < 30 && !mems.some((m) => m.sourceId === chatId); i++) {
      await new Promise((r) => setTimeout(r, 200));
      mems = (await admin.json("GET", "/api/memory")).items;
    }
    expect(mems.some((m) => m.sourceId === chatId && /bullet points/.test(m.text))).toBe(true);
    const u = await admin.json("DELETE", `/api/chats/${chatId}/last`);
    expect(u.question).toBe("Please always answer in bullet points");
    expect(u.memoriesRemoved).toBe(1);
    const chat = await admin.json("GET", `/api/chats/${chatId}`);
    expect(chat.messages.map((m: any) => m.content)).toEqual([
      "First question",
      expect.stringMatching(/First question/),
    ]);
    mems = (await admin.json("GET", "/api/memory")).items;
    expect(mems.some((m) => m.sourceId === chatId)).toBe(false);
    // Retry with a different model: the same question again, picked model.
    const again = await admin.post("/api/ask", {
      question: u.question,
      mode: "general",
      chatId,
      model: `${broken}::broken-model`,
    });
    expect(again.status).toBe(424);
    const ok = await askGeneral(admin, u.question, { chatId, model: "builtin::local-qwen" });
    expect(ok.message.model).toBe("local-qwen");
    await admin.json("PATCH", "/api/memory", { remember: false });
    // Nothing left to undo after both turns go.
    await admin.json("DELETE", `/api/chats/${chatId}/last`);
    await admin.json("DELETE", `/api/chats/${chatId}/last`);
    const none = await admin.del(`/api/chats/${chatId}/last`);
    expect(none.status).toBe(409);
  });

  it("the checker flags issues under the answer without changing it", async () => {
    await admin.json("PATCH", "/api/settings/model-fallbacks", { checkerModel: "builtin::local-qwen" });
    const r = await askGeneral(admin, "Does the office open on Tuesday?");
    expect(r.message.content).toMatch(/You asked: .*Tuesday/);
    expect(r.message.check).toEqual({
      model: "local-qwen",
      status: "issues",
      issues: ["The sources do not say the office opens on Tuesday."],
    });
    const chat = await admin.json("GET", `/api/chats/${r.chatId}`);
    expect(chat.messages.at(-1).check.status).toBe("issues");
    expect(chat.messages.at(-1).content).toBe(r.message.content);
    const ok = await askGeneral(admin, "What is a deposit?");
    expect(ok.message.check.status).toBe("ok");
    // Streaming: the review follows the answer as its own event.
    const res = await admin.post("/api/ask", { question: "Open on Tuesday?", mode: "general", stream: true });
    const text = await res.text();
    expect(text).toMatch(/event: checking/);
    const check = JSON.parse(/event: check\ndata: (.*)\n/.exec(text)![1]!);
    expect(check.check.status).toBe("issues");
    // A checker must be a model the use allows.
    const bad = await admin.patch("/api/settings/model-fallbacks", { checkerModel: `${cloud}::qwen/qwen4-35b-a3b` });
    expect(bad.status).toBe(400);
    const log = (await admin.json("GET", "/api/activity")).activity as any[];
    expect(log.some((l) => l.action === "answer.check")).toBe(true);
    await admin.json("PATCH", "/api/settings/model-fallbacks", { checkerModel: null });
  });

  it("backups and the checker are not readable without signing in", async () => {
    const r = await fetch(`${base}/api/settings/model-fallbacks`);
    expect([401, 403]).toContain(r.status);
  });
});
