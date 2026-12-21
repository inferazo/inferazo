import path from "node:path";
import { describe, expect, inject, it } from "vitest";
import { type Client, FIX, fakeRequests, newTenant, signIn, uploadFile } from "./helpers";

/** onprem mode: one tenant, invite-only after the first admin, local model, OpenRouter only when allowed per use. */
const env = inject("onprem");
const fake = inject("fakeLlm");
const base = env.APP_URL as string;
const outbox = env.MAIL_OUTBOX_DIR as string;
let admin: Client;

describe("onprem", () => {
  it("the first person becomes the owner of the single tenant", async () => {
    // Other files (M5 admin, coding, computers) share this install and the same first admin; whichever file runs
    // first onboards Dana, so sign in if she already owns the tenant.
    admin = await newTenant(base, outbox, "dana@harbor.example", "Harbor Legal").then(
      (t) => t.c,
      () => signIn(base, outbox, "dana@harbor.example"),
    );
    const me = await admin.json("GET", "/api/me");
    expect(me).toMatchObject({ mode: "onprem", role: "owner", plan: "onprem" });
    expect(me.spend.capUsd).toBeNull();
  });

  it("no second tenant can be created", async () => {
    const r = await admin.post("/api/onboarding", { name: "Another firm" });
    expect(r.status).toBe(403);
  });

  it("strangers cannot sign up", async () => {
    await expect(signIn(base, outbox, "stranger@else.example")).rejects.toThrow();
  });

  it("invited people can", async () => {
    await admin.json("POST", "/api/admin/invitations", { email: "sam@harbor.example", role: "member" }, 201);
    const sam = await signIn(base, outbox, "sam@harbor.example");
    const { invitations } = await admin.json("GET", "/api/admin/members");
    await sam.json("POST", "/api/invitations/accept", { id: invitations[0].id });
    expect((await sam.json("GET", "/api/me")).role).toBe("member");
  });

  it("Ask uses the local model URL and sends no OpenRouter routing", async () => {
    await uploadFile(admin, path.join(FIX, "lease.pdf"));
    await fetch(`${fake}/__reset`);
    const r = await admin.json("POST", "/api/ask", { question: "What notice period does the lease require?" });
    expect(r.message.citations[0].filename).toBe("lease.pdf");
    const reqs = await fakeRequests(fake);
    expect(reqs[0].body.model).toBe("local-qwen");
    expect(reqs[0].body.provider).toBeUndefined();
    const log = (await admin.json("GET", "/api/activity")).activity as any[];
    expect(log.find((l) => l.action === "model.call").costUsd).toBe(0);
  });

  it("OpenRouter is off until an admin allows it for the use, and then always ZDR", async () => {
    const { id } = await admin.json(
      "POST",
      "/api/settings/model-sources",
      { kind: "openrouter", name: "OpenRouter", apiKey: "office-key-not-real", models: ["qwen/qwen4-35b-a3b"] },
      201,
    );
    const list = await admin.json("GET", "/api/settings/model-sources");
    const src = list.sources.find((s: any) => s.id === id);
    expect(src.allowedUses).toEqual([]);
    expect(JSON.stringify(list)).not.toContain("office-key-not-real");

    await admin.json("PATCH", "/api/settings/tenant", { askSourceId: id });
    const refused = await admin.post("/api/ask", { question: "What notice period does the lease require?" });
    expect(refused.status).toBe(403);
    expect((await refused.json()).code).toBe("cloud_not_allowed");

    await admin.json("PATCH", `/api/settings/model-sources/${id}`, { allowedUses: ["ask"] });
    await fetch(`${fake}/__reset`);
    await admin.json("POST", "/api/ask", { question: "What notice period does the lease require?" });
    const reqs = await fakeRequests(fake);
    expect(reqs[0].body.provider).toEqual({ data_collection: "deny", zdr: true });
    expect(reqs[0].headers.authorization).toBe("present");
    // The coding chat is its own use: allowing OpenRouter for Ask doesn't send code there.
    const code = await admin.post("/api/ask", { question: "fix this", mode: "code" });
    expect(code.status).toBe(403);
    expect((await code.json()).code).toBe("cloud_not_allowed");
    await admin.json("PATCH", "/api/settings/tenant", { askSourceId: null });
  });

  it("the coding chat uses the server's own model, unmetered", async () => {
    await fetch(`${fake}/__reset`);
    const r = await admin.json("POST", "/api/ask", { question: "Explain this regex: ^a+$", mode: "code" });
    expect(r.message.answerKind).toBe("code");
    const reqs = await fakeRequests(fake);
    expect(reqs).toHaveLength(1);
    expect(reqs[0].body.model).toBe("local-qwen");
    expect(reqs[0].body.provider).toBeUndefined();
    expect((await admin.get("/code")).headers.get("location")).toMatch(/\/ask\/code$/);
  });

  it("members cannot manage model sources", async () => {
    const sam = await signIn(base, outbox, "sam@harbor.example");
    expect((await sam.get("/api/settings/model-sources")).status).toBe(403);
  });
});
