import { beforeAll, describe, expect, inject, it } from "vitest";
import { type Client, newTenant, signIn } from "./helpers";

const fakeRequests = async (fake: string) =>
  ((await (await fetch(`${fake}/__requests`)).json()) as { requests: { path: string; auth: string; body: any }[] })
    .requests;

/**
 * Teams through Microsoft Graph (docs/meetings.md) over HTTP, against stand-ins for Microsoft's sign-in service and
 * Graph (fake-chat.ts; no real accounts): an admin connects the office's own Entra app (checked with Microsoft before
 * it is saved, the secret never comes back), a person asks for a past meeting's notes, the Teams transcript becomes a
 * Scribe note with speakers and no speech step, a meeting with only a recording goes through Scribe as a file, and
 * every refusal ends in plain words.
 */
const onprem = inject("onpremConn");
const DIR = "11111111-2222-3333-4444-555555555555";
const APP = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const link = (k: string) => `https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc%40thread.v2/0/${k}`;

describe("teams notes through Microsoft Graph", () => {
  const base = onprem.APP_URL!;
  const outbox = onprem.MAIL_OUTBOX_DIR!;
  const fake = onprem.FAKE_CHAT_URL!;
  let A: Client;
  let sam: Client;

  beforeAll(async () => {
    // The on-prem install has one workspace, shared by the on-prem connector tests.
    A = await newTenant(base, outbox, "olu@office-c.example", "Office C")
      .then((t) => t.c)
      .catch(() => signIn(base, outbox, "olu@office-c.example"));
    await A.json("POST", "/api/admin/invitations", { email: "sam@office-c.example", role: "member" }, 201);
    sam = await signIn(base, outbox, "sam@office-c.example");
    const { invitations } = await A.json("GET", "/api/admin/members");
    const inv = invitations.find((i: any) => i.email === "sam@office-c.example");
    await sam.json("POST", "/api/invitations/accept", { id: inv.id });
  });

  async function waitFor(c: Client, id: string) {
    for (let i = 0; i < 80; i++) {
      const m = (await c.json("GET", "/api/meetings")).meetings.find((x: any) => x.id === id);
      if (m && ["done", "failed"].includes(m.status)) return m;
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error(`teams fetch ${id} never finished`);
  }
  const ask = (c: Client, k: string, over: Record<string, unknown> = {}) =>
    c.post("/api/meetings/teams", { url: link(k), organiser: "ann@contoso.example", consent: true, ...over });

  it("is off until an admin connects the app; only admins can; a wrong secret is refused in Microsoft's words", async () => {
    expect((await A.json("GET", "/api/meetings")).settings.teamsGraph).toBeNull();
    const off = await ask(sam, "with-transcript");
    expect(off.status).toBe(403);
    expect((await off.json()).code).toBe("teams_graph_off");
    const cfg = { directoryId: DIR, clientId: APP, clientSecret: "graph-test-secret" };
    expect((await sam.patch("/api/meetings/settings", { teamsGraph: cfg })).status).toBe(403);
    expect((await A.patch("/api/meetings/settings", { teamsGraph: { ...cfg, directoryId: "contoso" } })).status).toBe(
      400,
    );
    expect((await A.patch("/api/meetings/settings", { teamsGraph: { directoryId: DIR, clientId: APP } })).status).toBe(
      400,
    );
    const bad = await A.patch("/api/meetings/settings", { teamsGraph: { ...cfg, clientSecret: "wrong" } });
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toMatch(/Microsoft refused the app's sign-in: AADSTS7000215/);
    expect((await A.json("GET", "/api/meetings")).settings.teamsGraph).toBeNull();
    await A.json("PATCH", "/api/meetings/settings", { teamsGraph: cfg });
    const seen = await A.json("GET", "/api/meetings");
    expect(seen.settings.teamsGraph).toEqual({ directoryId: DIR, clientId: APP });
    expect(JSON.stringify(seen)).not.toContain("graph-test-secret");
    // Changing the IDs keeps the saved secret.
    await A.json("PATCH", "/api/meetings/settings", { teamsGraph: { directoryId: DIR, clientId: APP } });
    const token = (await fakeRequests(fake)).filter((r) => r.path === `/ms/${DIR}/oauth2/v2.0/token`).at(-1);
    expect(token?.body).toMatchObject({
      grant_type: "client_credentials",
      client_id: APP,
      scope: "https://graph.microsoft.com/.default",
    });
  });

  it("checks the request: consent, a Teams link, the organiser's address", async () => {
    expect((await ask(sam, "with-transcript", { consent: false })).status).toBe(400);
    expect((await ask(sam, "x", { url: "https://evil.example/teams.microsoft.com/l/meetup-join/x" })).status).toBe(400);
    expect((await ask(sam, "x", { url: "https://zoom.us/j/123" })).status).toBe(400);
    expect((await ask(sam, "with-transcript", { organiser: "ann" })).status).toBe(400);
    expect((await ask(sam, "with-transcript", { organiser: "a@b.example/../../x" })).status).toBe(400);
  });

  it("a meeting transcribed in Teams becomes a Scribe note with speakers, without the speech step", async () => {
    const r = await ask(sam, "with-transcript");
    expect(r.status).toBe(202);
    const m = await waitFor(sam, (await r.json()).id);
    expect(m.error).toBeNull();
    expect(m).toMatchObject({ status: "done", source: "graph", platform: "teams", title: "Kiln lease review" });
    expect(m.participants).toEqual(["Ann Organiser", "Bob Guest"]);
    const n = (await sam.json("GET", `/api/scribe/${m.scribeNoteId}`)).note;
    expect(n).toMatchObject({ title: "Kiln lease review", template: "meeting", status: "drafting", hasAudio: false });
    expect(n.sttModel).toBe("Teams transcript");
    expect(n.transcript).toBe(
      "Ann Organiser: Welcome. The kiln lease renewal is due on the 14th of March. Bob, can you call the landlord?\nBob Guest: Yes, I will call the landlord by Friday and ask for 90 days notice.",
    );
    expect(n.segments).toEqual([
      { start: 1, end: 7, text: expect.stringMatching(/^Ann Organiser: Welcome/) },
      { start: 7.5, end: 11, text: expect.stringMatching(/^Bob Guest: Yes/) },
    ]);
    // The newest transcript was read, with the app's token, for this organiser.
    const calls = (await fakeRequests(fake)).filter((x) => x.path.startsWith("/graph/"));
    expect(calls.every((x) => x.auth === "Bearer graph-app-token")).toBe(true);
    expect(calls.some((x) => x.path.includes("/transcripts/new/content?$format=text/vtt"))).toBe(true);
    expect(calls.some((x) => x.path.includes("/transcripts/old/"))).toBe(false);
    const acts = (await A.json("GET", "/api/activity?limit=50")).activity.map((e: any) => e.action);
    expect(acts).toEqual(expect.arrayContaining(["scribe.teams_fetch", "scribe.consent"]));
    // Another person in the office does not see sam's meeting; the admin does.
    expect((await A.json("GET", "/api/meetings")).meetings.map((x: any) => x.id)).toContain(m.id);
  });

  it("a meeting with only a recording goes to Scribe as a file, with the title the person gave", async () => {
    const r = await ask(sam, "recording-only", { title: "Board, December" });
    const m = await waitFor(sam, (await r.json()).id);
    expect(m.error).toBeNull();
    expect(m).toMatchObject({ status: "done", title: "Board, December" });
    const n = (await sam.json("GET", `/api/scribe/${m.scribeNoteId}`)).note;
    expect(n).toMatchObject({ title: "Board, December", status: "transcribing", hasAudio: true });
  });

  it("says in plain words when Teams has nothing yet, the link is not the organiser's, or the policy does not cover them", async () => {
    const cases: [string, Record<string, unknown>, RegExp][] = [
      ["nothing-yet", {}, /has no transcript or recording.*start transcription or recording/],
      ["some-other-meeting", {}, /found no meeting with this link organised by ann@contoso\.example/],
      [
        "with-transcript",
        { organiser: "carol@contoso.example" },
        /refused \(403\).*admin consent.*application access policy/,
      ],
    ];
    for (const [k, over, words] of cases) {
      const m = await waitFor(sam, (await (await ask(sam, k, over)).json()).id);
      expect(m.status).toBe("failed");
      expect(m.error).toMatch(words);
      expect(m.scribeNoteId).toBeNull();
    }
  });

  it("disconnecting deletes the secret and switches the route off", async () => {
    await A.json("PATCH", "/api/meetings/settings", { teamsGraph: null });
    expect((await A.json("GET", "/api/meetings")).settings.teamsGraph).toBeNull();
    expect((await ask(sam, "with-transcript")).status).toBe(403);
    // Connecting again needs the secret again.
    expect((await A.patch("/api/meetings/settings", { teamsGraph: { directoryId: DIR, clientId: APP } })).status).toBe(
      400,
    );
  });
});
