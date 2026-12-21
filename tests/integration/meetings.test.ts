import { beforeAll, describe, expect, inject, it } from "vitest";
import { type Client, newTenant, signIn } from "./helpers";

/**
 * Ask → Scribe → Meetings over HTTP (on-prem, the fake meeting runner): off until an admin switches it on; the person
 * must confirm the organiser knows; the bot "joins", lists who was there, leaves, and Scribe gets the recording with
 * the General meeting template and the meeting's title. A meeting that refuses guests ends with plain words.
 */
const onprem = inject("onpremConn");

describe("meeting bot", () => {
  const base = onprem.APP_URL!;
  const outbox = onprem.MAIL_OUTBOX_DIR!;
  let A: Client;

  beforeAll(async () => {
    A = await newTenant(base, outbox, "olu@office-c.example", "Office C")
      .then((t) => t.c)
      .catch(() => signIn(base, outbox, "olu@office-c.example"));
  });

  async function waitFor(id: string, status: string[]) {
    for (let i = 0; i < 80; i++) {
      const d = await A.json("GET", "/api/meetings");
      const m = d.meetings.find((x: any) => x.id === id);
      if (m && status.includes(m.status)) return m;
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error(`meeting ${id} never reached ${status}`);
  }

  it("is off until an admin switches it on", async () => {
    const d = await A.json("GET", "/api/meetings");
    expect(d.runsHere).toBe(true);
    expect(d.botName).toBe("Inferazo notes (recording)");
    const r = await A.post("/api/meetings", { url: "https://meet.jit.si/KilnWeekly", consent: true });
    expect(r.status).toBe(403);
    await A.json("PATCH", "/api/meetings/settings", { enabled: true, maxMinutes: 30 });
  });

  it("needs the organiser's knowledge and a meeting link", async () => {
    expect((await A.post("/api/meetings", { url: "https://meet.jit.si/KilnWeekly" })).status).toBe(400);
    expect((await A.post("/api/meetings", { url: "https://example.com/x", consent: true })).status).toBe(400);
  });

  it("joins, records, leaves and hands the audio to Scribe with the meeting title", async () => {
    const m = await A.json(
      "POST",
      "/api/meetings",
      { url: "https://meet.jit.si/KilnWeekly", title: "Kiln weekly", consent: true },
      202,
    );
    expect(m.platform).toBe("jitsi");
    const done = await waitFor(m.id, ["done", "failed"]);
    expect(done.error).toBeNull();
    expect(done.status).toBe("done");
    expect(done.participants).toEqual(["Ann Organiser", "Bob Guest"]);
    const notes = (await A.json("GET", "/api/scribe")).notes;
    const n = notes.find((x: any) => x.id === done.scribeNoteId);
    expect(n.title).toBe("Kiln weekly");
    expect(n.template).toBe("meeting");
    const act = await A.json("GET", "/api/activity?limit=50");
    const actions = act.activity.map((e: any) => e.action);
    expect(actions).toEqual(expect.arrayContaining(["scribe.meeting_join", "scribe.meeting_left"]));
  });

  it("Zoom through the office's own Meeting SDK app: saved sealed, used for Zoom links, Zoom's refusal in plain words", async () => {
    const cfg = {
      sdkKey: "abcDEF123456_sdk-key",
      sdkVersion: "3.13.2",
      sdkSecret: "zoom-sdk-test-secret-0123456789",
      acceptTerms: true,
    };
    expect((await A.json("GET", "/api/meetings")).settings.zoomSdk).toBeNull();
    for (const bad of [
      { ...cfg, acceptTerms: false },
      { ...cfg, sdkVersion: "latest" },
      { ...cfg, sdkKey: "x" },
      { ...cfg, sdkSecret: "" },
    ])
      expect((await A.patch("/api/meetings/settings", { zoomSdk: bad })).status).toBe(400);
    await A.json("PATCH", "/api/meetings/settings", { zoomSdk: cfg });
    const seen = await A.json("GET", "/api/meetings");
    expect(seen.settings.zoomSdk).toMatchObject({
      sdkKey: cfg.sdkKey,
      sdkVersion: "3.13.2",
      termsAcceptedBy: "olu@office-c.example",
    });
    expect(JSON.stringify(seen)).not.toContain(cfg.sdkSecret);
    expect(JSON.stringify(await A.json("GET", "/api/activity?limit=50"))).not.toContain(cfg.sdkSecret);
    // A new version keeps the saved secret (the terms are confirmed again).
    await A.json("PATCH", "/api/meetings/settings", {
      zoomSdk: { sdkKey: cfg.sdkKey, sdkVersion: "3.13.3", acceptTerms: true },
    });

    const join = (url: string) => A.json("POST", "/api/meetings", { url, title: "Zoom call", consent: true }, 202);
    const ok = await waitFor((await join("https://us02web.zoom.us/j/81234567890?pwd=abc123")).id, ["done", "failed"]);
    expect(ok.error).toBeNull();
    expect(ok.participants).toContain("via Meeting SDK 3.13.3");
    // A meeting hosted by another Zoom account before Zoom approved the app.
    const other = await waitFor((await join("https://zoom.us/j/99912345678")).id, ["done", "failed"]);
    expect(other.status).toBe("failed");
    expect(other.error).toMatch(
      /Zoom refused the bot: This app is not approved.*Zoom must have approved your Meeting SDK app/,
    );
    // A personal link has no meeting number for the SDK.
    const vanity = await waitFor((await join("https://zoom.us/my/ann.organiser")).id, ["done", "failed"]);
    expect(vanity.error).toMatch(/needs a link with the meeting number/);

    await A.json("PATCH", "/api/meetings/settings", { zoomSdk: null });
    expect((await A.json("GET", "/api/meetings")).settings.zoomSdk).toBeNull();
    const guest = await waitFor((await join("https://us02web.zoom.us/j/81234567890")).id, ["done", "failed"]);
    expect(guest.participants).toEqual(["Ann Organiser", "Bob Guest"]);
  });

  it("says why when a meeting does not admit the bot", async () => {
    const m = await A.json(
      "POST",
      "/api/meetings",
      { url: "https://teams.microsoft.com/l/meetup-join/cannot-join", title: "Board", consent: true },
      202,
    );
    const f = await waitFor(m.id, ["failed", "done"]);
    expect(f.status).toBe("failed");
    expect(f.error).toMatch(/anonymous join/);
  });
});
