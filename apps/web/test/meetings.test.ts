import { readFileSync } from "node:fs";
import path from "node:path";
import { checkCreate, policyFromEnv } from "@inferazo/docker-proxy";
import { describe, expect, it } from "vitest";
import { BOT_NAME, joinError, meetContainerSpec, meetingHosts, meetingPlatform } from "../lib/server/meetings";

/** Meeting bot: links are recognised, the container passes the Docker socket proxy, the bot is always named. */
describe("meeting bot", () => {
  it("recognises Teams, Zoom and Jitsi links and refuses others", () => {
    expect(meetingPlatform("https://teams.microsoft.com/l/meetup-join/19%3ameeting_x/0?context=%7b%7d").platform).toBe(
      "teams",
    );
    expect(meetingPlatform("https://us02web.zoom.us/j/81234567890?pwd=abc").platform).toBe("zoom");
    expect(meetingPlatform("https://meet.jit.si/KilnWeekly").platform).toBe("jitsi");
    expect(() => meetingPlatform("http://teams.microsoft.com/l/x")).toThrow(/https/);
    expect(() => meetingPlatform("not a link")).toThrow();
    expect(() => meetingPlatform("https://teams.microsoft.com.evil.example/l/x")).toThrow();
  });

  it("lets the bot's browser reach only the meeting's hosts", () => {
    expect(meetingHosts("https://meet.example.org/room", "jitsi")).toEqual(["meet.example.org"]);
    expect(meetingHosts("https://us02web.zoom.us/j/1", "zoom")).toContain("*.zoom.us");
    expect(meetingHosts("https://teams.microsoft.com/l/x", "teams").every((h) => !h.includes("zoom"))).toBe(true);
  });

  it("builds a container the Docker socket proxy accepts (and only with the meetbot role)", () => {
    const env = {
      MEETBOT_IMAGE: "inferazo/meetbot:1",
      MEETBOT_NETWORK: "inferazo-desk",
      MEETBOT_PROXY_URL: "http://desk-egress:3128",
      CODING_SCRATCH_VOLUME: "inferazo_scratch",
    };
    const spec = meetContainerSpec(
      { tenantId: "t1", meetingId: "m1", url: "https://meet.jit.si/x", platform: "jitsi", maxMinutes: 60 },
      env,
    );
    expect(spec.body.Env).toContain(`MEET_NAME=${BOT_NAME}`);
    expect(spec.body.Env).toContain("MEET_PROXY=http://desk-egress:3128");
    const policy = policyFromEnv({
      DOCKER_PROXY_IMAGES: "inferazo/meetbot:1",
      DOCKER_PROXY_NETWORKS: "none,inferazo-desk",
      DOCKER_PROXY_ROLES: "meetbot",
      DOCKER_PROXY_SCRATCH_VOLUMES: "inferazo_scratch",
    });
    expect(() => checkCreate(spec.body, policy)).not.toThrow();
    expect(() => checkCreate(spec.body, { ...policy, roles: ["desk"] })).toThrow(/role/);
  });

  it("explains why it could not join in plain words", () => {
    expect(joinError("zoom_sign_in_or_captcha")).toMatch(/Meeting SDK/);
    expect(joinError("teams_sign_in_required")).toMatch(/anonymous join/);
  });

  it("the bot announces itself and never joins muted-hidden (name and chat line are in the image)", () => {
    const py = readFileSync(path.join(__dirname, "../../../infra/meetbot/meetbot.py"), "utf8");
    expect(py).toContain('"Inferazo notes (recording)"');
    expect(py).toMatch(/def announce/);
    expect(py).toMatch(/reason = "alone"/);
  });
});
