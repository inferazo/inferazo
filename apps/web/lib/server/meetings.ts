import { mkdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { DockerApi, dockerSocket } from "@inferazo/bots/docker";
import { loadConfig, scribeAudioKey, tenantLogger } from "@inferazo/core";
import { connectors, getDb, logActivity, meetingSessions, member, user, withTenant } from "@inferazo/db";
import { and, desc, eq, inArray, lte, sql } from "drizzle-orm";
import type { TenantContext } from "./context";
import { assertRunsHere, getFeature, getFeatureSecrets, setFeature } from "./features";
import { gw, userPrincipal } from "./gateway";
import { HttpError } from "./http";
import { createScribeNote } from "./scribe";
import { db, files } from "./services";
import { checkGraphConfig, graphToken, type TeamsGraphConfig } from "./teams-graph";
import { checkZoomSdkConfig, type ZoomSdkConfig, type ZoomSdkJoin, zoomSdkJoin, zoomSdkOrigin } from "./zoom-sdk";

/**
 * Meeting bot (Ask → Scribe → Meetings), admin-enabled. A person pastes a Teams, Zoom or Jitsi link (or the admin's
 * chosen calendar has an event marked "Inferazo notes"); a locked container (infra/meetbot: Xvfb, Chromium,
 * PulseAudio, ffmpeg) joins through the meeting's own web client as the visible guest "Inferazo notes
 * (recording)", says so in the meeting chat, records the meeting's sound and the participant list, and leaves when
 * the meeting ends, when it is removed, when it is alone or at the time limit. The audio then goes to Scribe with
 * the General meeting template and the meeting's title. Consent: it never joins hidden; the person starting it
 * confirms the organiser knows, and everyone in the meeting sees it in the participant list and the chat.
 *
 * Runners: docker (the default; through the Docker socket proxy, role "meetbot", MEETBOT_IMAGE on MEETBOT_NETWORK,
 * the recording in a scratch-volume sub-folder) or fake (tests: MEET_RUNNER=fake). On-prem the bot sits on the
 * internal desk network and its browser reaches only the desk egress proxy (MEETBOT_PROXY_URL), which this module
 * tells to let through the meeting's own hosts (meetingHosts) for that container's address and nothing else.
 */
export const BOT_NAME = "Inferazo notes (recording)";
export const ANNOUNCE =
  "Hello, I am Inferazo notes. I am recording this meeting's sound so the organiser gets written notes. If you do not want that, remove me from the meeting.";
const ACTIVE = ["queued", "joining", "waiting", "recording"];

export type Platform = "teams" | "zoom" | "jitsi";

export function meetingPlatform(raw: string): { url: string; platform: Platform } {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new HttpError(400, "Paste the meeting's link (https://…)");
  }
  if (u.protocol !== "https:" && !(u.protocol === "http:" && process.env.MEET_ALLOW_HTTP === "1"))
    throw new HttpError(400, "Meeting links start with https://");
  const h = u.hostname.toLowerCase();
  if (h.endsWith("teams.microsoft.com") || h.endsWith("teams.live.com"))
    return { url: u.toString(), platform: "teams" };
  if (h.endsWith("zoom.us") || h.endsWith("zoom.com")) return { url: u.toString(), platform: "zoom" };
  const jitsiHosts = (process.env.MEET_JITSI_HOSTS ?? "meet.jit.si,8x8.vc")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (
    jitsiHosts.some((j) => h === j || h.endsWith(`.${j}`)) ||
    (loadConfig().mode === "onprem" && /\/[\w-]{3,}$/.test(u.pathname))
  )
    return { url: u.toString(), platform: "jitsi" };
  throw new HttpError(400, "That is not a Teams, Zoom or Jitsi meeting link", "unknown_meeting");
}

/** Plain words for what the bot reports when it cannot join. */
export function joinError(code: string): string {
  const m: Record<string, string> = {
    teams_sign_in_required:
      "Teams asked for a sign-in: this meeting does not let guests join from a browser. The organiser can allow anonymous join in the Teams admin centre.",
    teams_prejoin_not_found: "The Teams page did not show the join screen. The link may be wrong or expired.",
    zoom_sign_in_or_captcha:
      "Zoom asked the bot to sign in or prove it is human. Zoom meetings need a Zoom Meeting SDK app for bots; see the docs.",
    zoom_name_field_not_found: "The Zoom web page did not show the join screen. The link may be wrong or expired.",
    zoom_sdk_link:
      "The Zoom Meeting SDK needs a link with the meeting number (https://zoom.us/j/1234567890?pwd=…), not a personal link name.",
    zoom_sdk_load_failed:
      "Zoom's Meeting SDK could not be loaded from Zoom. Check the SDK version in the meeting settings and that the server can reach source.zoom.us.",
    not_admitted: "Nobody let the bot in from the lobby or waiting room in time.",
    bad_url: "The meeting link is not valid.",
  };
  if (code.startsWith("zoom_sdk:"))
    return `Zoom refused the bot: ${code.slice(9, 200)}. For meetings hosted by another Zoom account, Zoom must have approved your Meeting SDK app; also check the SDK key, the secret and the passcode in the link.`;
  return m[code] ?? `The bot could not join (${code.slice(0, 120)})`;
}

/** The hosts a meeting's web client needs (the egress allow-list for the bot's container). */
export function meetingHosts(url: string, platform: Platform): string[] {
  const host = new URL(url).hostname;
  if (platform === "teams")
    return [
      host,
      "teams.microsoft.com",
      "*.teams.microsoft.com",
      "teams.live.com",
      "*.teams.live.com",
      "*.skype.com",
      "*.office.net",
      "*.office.com",
      "*.microsoft.com",
      "*.microsoftonline.com",
      "*.msauth.net",
      "*.msftauth.net",
    ];
  if (platform === "zoom") return [host, "zoom.us", "*.zoom.us", "zoom.com", "*.zoom.com", "*.zoomgov.com"];
  return [host];
}

async function egress(method: string, body: unknown): Promise<void> {
  const base = process.env.DESK_EGRESS_URL;
  const token = process.env.DESK_EGRESS_TOKEN;
  if (!base || !token) return;
  const r = await fetch(`${base.replace(/\/+$/, "")}/__desk`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
  if (!r.ok) throw new Error(`egress ${method}: ${r.status}`);
}

// ---------------------------------------------------------------------------------------------------------------
// Runners

export interface MeetSpec {
  tenantId: string;
  meetingId: string;
  url: string;
  platform: Platform;
  maxMinutes: number;
  /** Zoom only, when the workspace has its Meeting SDK app set up: join through Zoom's SDK, not as a web guest. */
  zoomSdk?: ZoomSdkJoin;
}

export type MeetEvent =
  | { event: "joined"; title?: string }
  | { event: "waiting"; where?: string }
  | { event: "announced" }
  | { event: "participants"; names: string[] }
  | { event: "left"; reason: string; participants?: string[] }
  | { event: "error"; code: string };

export interface MeetResult {
  joined: boolean;
  audio: Buffer | null;
  participants: string[];
  title: string;
  reason: string;
}

export interface MeetRunner {
  readonly kind: "docker" | "fake";
  run(spec: MeetSpec, onEvent: (e: MeetEvent) => void): Promise<MeetResult>;
}

/** The container body: the proxy's sandbox hardening, role "meetbot", the recording in one scratch sub-folder. */
export function meetContainerSpec(spec: MeetSpec, env: Record<string, string | undefined> = process.env) {
  const volume = env.CODING_SCRATCH_VOLUME;
  const scratchDir = env.CODING_SCRATCH_DIR ?? "/scratch";
  const sub = `meet/${spec.tenantId}-${spec.meetingId}`;
  const mem = 1536 * 1024 * 1024;
  return {
    sub,
    hostDir: path.join(scratchDir, sub),
    body: {
      Image: env.MEETBOT_IMAGE ?? "inferazo/meetbot:latest",
      User: "65534:65534",
      Env: [
        `MEET_URL=${spec.url}`,
        `MEET_NAME=${BOT_NAME}`,
        `MEET_ANNOUNCE=${ANNOUNCE}`,
        `MEET_MAX_MINUTES=${spec.maxMinutes}`,
        "MEET_OUT=/out",
        ...(env.MEETBOT_PROXY_URL ? [`MEET_PROXY=${env.MEETBOT_PROXY_URL}`] : []),
        ...(spec.zoomSdk
          ? [
              `MEET_ZOOM_SDK_ORIGIN=${zoomSdkOrigin(env)}`,
              `MEET_ZOOM_SDK_VERSION=${spec.zoomSdk.sdkVersion}`,
              `MEET_ZOOM_SDK_KEY=${spec.zoomSdk.sdkKey}`,
              `MEET_ZOOM_SIGNATURE=${spec.zoomSdk.signature}`,
              `MEET_ZOOM_NUMBER=${spec.zoomSdk.meetingNumber}`,
              `MEET_ZOOM_PASSCODE=${spec.zoomSdk.passcode}`,
            ]
          : []),
      ],
      Labels: { "inferazo.role": "meetbot", "inferazo.tenant": spec.tenantId, "inferazo.meeting": spec.meetingId },
      HostConfig: {
        ReadonlyRootfs: true,
        CapDrop: ["ALL"],
        SecurityOpt: ["no-new-privileges"],
        NetworkMode: env.MEETBOT_NETWORK ?? "inferazo-desk",
        Memory: mem,
        MemorySwap: mem,
        NanoCpus: 1_000_000_000,
        PidsLimit: 512,
        ShmSize: 256 * 1024 * 1024,
        Init: true,
        Mounts: [
          { Type: "tmpfs", Target: "/tmp", TmpfsOptions: { SizeBytes: 512 * 1024 * 1024 } },
          ...(volume
            ? [{ Type: "volume", Source: volume, Target: "/out", VolumeOptions: { Subpath: sub, NoCopy: true } }]
            : []),
        ],
      },
    },
  };
}

function parseEvents(text: string): MeetEvent[] {
  return text
    .split("\n")
    .map((l) => {
      try {
        const o = JSON.parse(l);
        return typeof o?.event === "string" ? (o as MeetEvent) : null;
      } catch {
        return null;
      }
    })
    .filter((x): x is MeetEvent => x !== null);
}

export class DockerMeetRunner implements MeetRunner {
  readonly kind = "docker" as const;
  constructor(private readonly docker = new DockerApi(dockerSocket())) {}
  async run(spec: MeetSpec, onEvent: (e: MeetEvent) => void): Promise<MeetResult> {
    const { body, hostDir } = meetContainerSpec(spec);
    mkdirSync(hostDir, { recursive: true, mode: 0o777 });
    const { Id: id } = await this.docker.json<{ Id: string }>("POST", "/containers/create", body);
    let seen = 0;
    let ip = "";
    try {
      await this.docker.json("POST", `/containers/${id}/start`);
      if (process.env.MEETBOT_PROXY_URL) {
        const info = await this.docker.json<{ NetworkSettings: { Networks: Record<string, { IPAddress?: string }> } }>(
          "GET",
          `/containers/${id}/json`,
        );
        ip = Object.values(info.NetworkSettings.Networks)[0]?.IPAddress ?? "";
        if (ip) await egress("PUT", { ip, allow: meetingHosts(spec.url, spec.platform) });
      }
      const deadline = Date.now() + (spec.maxMinutes + 10) * 60_000;
      for (;;) {
        await new Promise((r) => setTimeout(r, 3000));
        const logs = DockerApi.demux((await this.docker.request("GET", `/containers/${id}/logs?stdout=1`)).body);
        const evs = parseEvents(logs);
        for (const e of evs.slice(seen)) onEvent(e);
        seen = evs.length;
        const st = await this.docker.json<{ State: { Running: boolean } }>("GET", `/containers/${id}/json`);
        if (!st.State.Running) break;
        if (Date.now() > deadline) {
          await this.docker.json("POST", `/containers/${id}/stop?t=20`).catch(() => {});
          break;
        }
      }
      const meta = (() => {
        try {
          return JSON.parse(readFileSync(path.join(hostDir, "meta.json"), "utf8"));
        } catch {
          return {};
        }
      })();
      let audio: Buffer | null = null;
      try {
        audio = readFileSync(path.join(hostDir, "meeting.ogg"));
      } catch {}
      return {
        joined: Boolean(meta.joinedAt),
        audio,
        participants: Array.isArray(meta.participants) ? meta.participants.map(String) : [],
        title: String(meta.title ?? ""),
        reason: String(meta.reason ?? "unknown"),
      };
    } finally {
      if (ip) await egress("DELETE", { ip }).catch(() => {});
      await this.docker.request("DELETE", `/containers/${id}?force=1`).catch(() => {});
      rmSync(hostDir, { recursive: true, force: true });
    }
  }
}

/** Tests: joins at once, sees two people, "records" MEET_FAKE_AUDIO (or a second of silence), leaves. */
export class FakeMeetRunner implements MeetRunner {
  readonly kind = "fake" as const;
  async run(spec: MeetSpec, onEvent: (e: MeetEvent) => void): Promise<MeetResult> {
    if (spec.platform === "zoom" && spec.zoomSdk) {
      // Stand-in for the SDK path: Zoom lets the app into its own account's meetings and refuses others until approved.
      if (spec.zoomSdk.meetingNumber.startsWith("999")) {
        onEvent({ event: "error", code: "zoom_sdk:This app is not approved to join meetings outside its account" });
        return {
          joined: false,
          audio: null,
          participants: [],
          title: "",
          reason: "zoom_sdk:This app is not approved to join meetings outside its account",
        };
      }
    }
    if (spec.url.includes("cannot-join")) {
      onEvent({ event: "error", code: "teams_sign_in_required" });
      return { joined: false, audio: null, participants: [], title: "", reason: "teams_sign_in_required" };
    }
    onEvent({ event: "joined", title: "Fake meeting" });
    onEvent({ event: "announced" });
    onEvent({ event: "participants", names: ["Ann Organiser", "Bob Guest"] });
    await new Promise((r) => setTimeout(r, 300));
    onEvent({ event: "left", reason: "alone" });
    const f = process.env.MEET_FAKE_AUDIO;
    const audio = f ? readFileSync(f) : silentWav();
    return {
      joined: true,
      audio,
      participants: spec.zoomSdk
        ? ["Ann Organiser", "Bob Guest", `via Meeting SDK ${spec.zoomSdk.sdkVersion}`]
        : ["Ann Organiser", "Bob Guest"],
      title: "Fake meeting",
      reason: "alone",
    };
  }
}

function silentWav(seconds = 1, rate = 16000): Buffer {
  const data = Buffer.alloc(seconds * rate * 2);
  const h = Buffer.alloc(44);
  h.write("RIFF", 0);
  h.writeUInt32LE(36 + data.length, 4);
  h.write("WAVEfmt ", 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36);
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

export function meetRunner(): MeetRunner {
  return process.env.MEET_RUNNER === "fake" ? new FakeMeetRunner() : new DockerMeetRunner();
}

// ---------------------------------------------------------------------------------------------------------------
// Settings, sessions

export interface MeetingSettings {
  enabled?: boolean;
  calendarConnectorId?: string | null;
  calendarBy?: string | null;
  maxMinutes?: number;
  /** Teams through Microsoft Graph (teams-graph.ts): the customer's Entra app. The secret is sealed, never returned. */
  teamsGraph?: (Partial<TeamsGraphConfig> & { clientSecret?: string }) | null;
  /** Zoom through the Meeting SDK (zoom-sdk.ts): the customer's Marketplace app. The secret is sealed, never returned. */
  zoomSdk?: (Partial<ZoomSdkConfig> & { sdkSecret?: string; acceptTerms?: boolean }) | null;
}

export async function meetingSettings(ctx: TenantContext): Promise<MeetingSettings> {
  return (
    await withTenant(db(), ctx.tenantId, (tx) =>
      getFeature<MeetingSettings & Record<string, unknown>>(tx, ctx.tenantId, "meetings"),
    )
  ).config;
}

export async function saveMeetingSettings(ctx: TenantContext, b: MeetingSettings) {
  assertRunsHere("meetings");
  const set: Record<string, unknown> = {};
  if (typeof b.enabled === "boolean") set.enabled = b.enabled;
  if (b.maxMinutes !== undefined) {
    const n = Math.floor(Number(b.maxMinutes));
    if (!(n >= 5 && n <= 240)) throw new HttpError(400, "Longest meeting: 5 to 240 minutes");
    set.maxMinutes = n;
  }
  if (b.calendarConnectorId !== undefined) {
    if (b.calendarConnectorId) {
      const [c] = await withTenant(db(), ctx.tenantId, (tx) =>
        tx
          .select()
          .from(connectors)
          .where(and(eq(connectors.tenantId, ctx.tenantId), eq(connectors.id, b.calendarConnectorId as string))),
      );
      if (!c || !["google_calendar", "outlook_calendar"].includes(c.kind))
        throw new HttpError(400, "Pick a Google or Outlook calendar connector");
    }
    set.calendarConnectorId = b.calendarConnectorId || null;
    set.calendarBy = b.calendarConnectorId ? ctx.userId : null;
  }
  let secrets: Record<string, string> | undefined;
  if (b.teamsGraph !== undefined) {
    const old = (await withTenant(db(), ctx.tenantId, (tx) => getFeatureSecrets(tx, ctx.tenantId, "meetings"))) ?? {};
    if (b.teamsGraph === null) {
      set.teamsGraph = null;
      const { teamsGraphSecret: _gone, ...rest } = old;
      secrets = rest;
    } else {
      const cfg = checkGraphConfig(b.teamsGraph);
      const secret = String(b.teamsGraph.clientSecret ?? "").trim() || old.teamsGraphSecret;
      if (!secret) throw new HttpError(400, "Paste the app's client secret (the Value, not the Secret ID)");
      // Saved only if Microsoft accepts it, so a typo shows now and not after the next meeting.
      await graphToken(cfg, secret);
      set.teamsGraph = cfg;
      secrets = { ...old, teamsGraphSecret: secret };
    }
  }
  if (b.zoomSdk !== undefined) {
    const old =
      secrets ?? (await withTenant(db(), ctx.tenantId, (tx) => getFeatureSecrets(tx, ctx.tenantId, "meetings"))) ?? {};
    if (b.zoomSdk === null) {
      set.zoomSdk = null;
      const { zoomSdkSecret: _gone, ...rest } = old;
      secrets = rest;
    } else {
      const cfg = checkZoomSdkConfig(b.zoomSdk);
      const secret = String(b.zoomSdk.sdkSecret ?? "").trim() || old.zoomSdkSecret;
      if (!secret || secret.length < 16)
        throw new HttpError(400, "Paste the Meeting SDK app's Client Secret (SDK secret)");
      set.zoomSdk = { ...cfg, termsAcceptedAt: new Date().toISOString(), termsAcceptedBy: ctx.email };
      secrets = { ...old, zoomSdkSecret: secret };
    }
  }
  await withTenant(db(), ctx.tenantId, async (tx) => {
    await setFeature(tx, ctx.tenantId, "meetings", set, ctx.userId, secrets);
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "scribe.meeting_settings",
      targetType: "feature",
      targetId: "meetings",
      detail: set,
    });
  });
}

export async function listMeetings(ctx: TenantContext) {
  const admin = ctx.role === "owner" || ctx.role === "admin";
  return withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select()
      .from(meetingSessions)
      .where(
        and(eq(meetingSessions.tenantId, ctx.tenantId), ...(admin ? [] : [eq(meetingSessions.createdBy, ctx.userId)])),
      )
      .orderBy(desc(meetingSessions.createdAt))
      .limit(50),
  );
}

async function update(tenantId: string, id: string, set: Partial<typeof meetingSessions.$inferInsert>) {
  await withTenant(db(), tenantId, (tx) =>
    tx
      .update(meetingSessions)
      .set(set)
      .where(and(eq(meetingSessions.tenantId, tenantId), eq(meetingSessions.id, id))),
  );
}

const g = globalThis as unknown as { __izMeetRunning?: Set<string> };
if (!g.__izMeetRunning) g.__izMeetRunning = new Set();
const running = g.__izMeetRunning;

/** A person asks the bot to join now. They confirm the organiser knows (consent); the bot is always visible. */
export async function startMeeting(ctx: TenantContext, b: { url?: unknown; title?: unknown; consent?: unknown }) {
  assertRunsHere("meetings");
  const st = await meetingSettings(ctx);
  if (!st.enabled) throw new HttpError(403, "An admin has not switched the meeting bot on", "meetings_off");
  if (b.consent !== true)
    throw new HttpError(400, "Confirm that the meeting's organiser knows the bot will join and record", "consent");
  const { url, platform } = meetingPlatform(String(b.url ?? ""));
  const title =
    String(b.title ?? "")
      .trim()
      .slice(0, 120) || `${platform[0]?.toUpperCase()}${platform.slice(1)} meeting`;
  const id = crypto.randomUUID();
  await withTenant(db(), ctx.tenantId, async (tx) => {
    const [busy] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(meetingSessions)
      .where(and(eq(meetingSessions.tenantId, ctx.tenantId), inArray(meetingSessions.status, ACTIVE.slice(1))));
    if ((busy?.n ?? 0) > 0) throw new HttpError(409, "The bot is already in a meeting for this workspace", "busy");
    await tx
      .insert(meetingSessions)
      .values({ id, tenantId: ctx.tenantId, createdBy: ctx.userId, url, platform, title });
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "scribe.meeting_join",
      targetType: "meeting",
      targetId: id,
      detail: { platform, consent: "organiser informed", source: "link" },
    });
  });
  void runMeeting(ctx, id, st.maxMinutes ?? 120);
  return { id, platform, title, status: "queued" };
}

export async function runMeeting(ctx: TenantContext, id: string, maxMinutes: number): Promise<void> {
  if (running.has(id)) return;
  running.add(id);
  const log = tenantLogger(ctx.tenantId);
  try {
    const [m] = await withTenant(db(), ctx.tenantId, (tx) =>
      tx
        .select()
        .from(meetingSessions)
        .where(and(eq(meetingSessions.tenantId, ctx.tenantId), eq(meetingSessions.id, id))),
    );
    if (m?.status !== "queued") return;
    await update(ctx.tenantId, id, { status: "joining" });
    let zoomSdk: ZoomSdkJoin | undefined;
    if (m.platform === "zoom") {
      const { cfg, secret } = await withTenant(db(), ctx.tenantId, async (tx) => ({
        cfg: (await getFeature<MeetingSettings & Record<string, unknown>>(tx, ctx.tenantId, "meetings")).config.zoomSdk,
        secret: (await getFeatureSecrets(tx, ctx.tenantId, "meetings"))?.zoomSdkSecret,
      }));
      if (cfg?.sdkKey && cfg.sdkVersion && secret) {
        try {
          zoomSdk = zoomSdkJoin({ sdkKey: cfg.sdkKey, sdkVersion: cfg.sdkVersion }, secret, m.url, maxMinutes);
        } catch {
          await update(ctx.tenantId, id, { status: "failed", error: joinError("zoom_sdk_link"), endedAt: new Date() });
          return;
        }
      }
    }
    const pending: Promise<void>[] = [];
    const res = await meetRunner().run(
      { tenantId: ctx.tenantId, meetingId: id, url: m.url, platform: m.platform as Platform, maxMinutes, zoomSdk },
      (e) => {
        if (e.event === "joined") pending.push(update(ctx.tenantId, id, { status: "recording", joinedAt: new Date() }));
        if (e.event === "waiting") pending.push(update(ctx.tenantId, id, { status: "waiting" }));
        if (e.event === "participants") pending.push(update(ctx.tenantId, id, { participants: e.names.slice(0, 200) }));
      },
    );
    await Promise.all(pending);
    if (!res.joined) {
      await update(ctx.tenantId, id, { status: "failed", error: joinError(res.reason), endedAt: new Date() });
      return;
    }
    const participants = res.participants.slice(0, 200);
    if (!res.audio || res.audio.length < 1000) {
      await update(ctx.tenantId, id, {
        status: "failed",
        participants,
        error: "Nothing was recorded",
        endedAt: new Date(),
      });
      return;
    }
    const noteId = crypto.randomUUID();
    const ogg = res.audio.subarray(0, 4).toString() === "OggS";
    await files().put(ctx.tenantId, scribeAudioKey(ctx.tenantId, noteId), new Uint8Array(res.audio));
    await createScribeNote(ctx, {
      id: noteId,
      title: m.title,
      source: "upload",
      filename: ogg ? "meeting.ogg" : "meeting.wav",
      mime: ogg ? "audio/ogg" : "audio/wav",
      size: res.audio.length,
      template: "meeting",
    });
    await update(ctx.tenantId, id, { status: "done", participants, scribeNoteId: noteId, endedAt: new Date() });
    await withTenant(db(), ctx.tenantId, (tx) =>
      logActivity(tx, {
        tenantId: ctx.tenantId,
        actorId: ctx.userId,
        actorEmail: ctx.email,
        action: "scribe.meeting_left",
        targetType: "meeting",
        targetId: id,
        detail: { reason: res.reason, participants: participants.length, note: noteId },
      }),
    );
  } catch (e) {
    log.warn("meeting bot failed", { error: (e as Error).message });
    await update(ctx.tenantId, id, {
      status: "failed",
      error: (e as Error).message.slice(0, 300),
      endedAt: new Date(),
    }).catch(() => {});
  } finally {
    running.delete(id);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Calendar: events marked "Inferazo notes" with a meeting link are joined at their start time.

interface CalEvent {
  id: string;
  subject: string;
  start: string;
  joinUrl?: string;
  notes?: boolean;
}

async function ctxFor(tenantId: string, userId: string): Promise<TenantContext | null> {
  const [p] = await getDb(loadConfig().databaseUrl)
    .select({ role: member.role, email: user.email, name: user.name })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .where(and(eq(member.organizationId, tenantId), eq(member.userId, userId)));
  if (!p || (p.role !== "owner" && p.role !== "admin")) return null;
  return {
    tenantId,
    tenantName: "",
    userId,
    email: p.email,
    name: p.name,
    role: p.role as TenantContext["role"],
    log: tenantLogger(tenantId),
  };
}

/** Reads the chosen calendar (as the admin who chose it) and queues marked meetings; starts those now due. */
export async function scanCalendar(ctx: TenantContext, now = new Date()): Promise<{ queued: number; started: number }> {
  const st = await meetingSettings(ctx);
  if (!st.enabled || !st.calendarConnectorId) return { queued: 0, started: 0 };
  const [c] = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select()
      .from(connectors)
      .where(and(eq(connectors.tenantId, ctx.tenantId), eq(connectors.id, st.calendarConnectorId as string))),
  );
  if (!c) return { queued: 0, started: 0 };
  const res = await gw().gateway.callTool(ctx.tenantId, userPrincipal(ctx), `${c.handle}__list_events`, {
    from: new Date(now.getTime() - 10 * 60_000).toISOString(),
    to: new Date(now.getTime() + 24 * 3600_000).toISOString(),
    limit: 50,
  });
  let events: CalEvent[] = [];
  try {
    events = JSON.parse(res.content[0]?.text ?? "[]");
  } catch {}
  let queued = 0;
  for (const e of events) {
    if (!e.notes || !e.joinUrl) continue;
    let p: ReturnType<typeof meetingPlatform>;
    try {
      p = meetingPlatform(e.joinUrl);
    } catch {
      continue;
    }
    const rows = await withTenant(db(), ctx.tenantId, (tx) =>
      tx
        .insert(meetingSessions)
        .values({
          id: crypto.randomUUID(),
          tenantId: ctx.tenantId,
          createdBy: ctx.userId,
          url: p.url,
          platform: p.platform,
          title: String(e.subject || "Meeting").slice(0, 120),
          source: "calendar",
          eventId: String(e.id).slice(0, 300),
          startsAt: new Date(e.start),
        })
        .onConflictDoNothing()
        .returning({ id: meetingSessions.id }),
    );
    queued += rows.length;
  }
  const due = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select()
      .from(meetingSessions)
      .where(
        and(
          eq(meetingSessions.tenantId, ctx.tenantId),
          eq(meetingSessions.status, "queued"),
          eq(meetingSessions.source, "calendar"),
          lte(meetingSessions.startsAt, new Date(now.getTime() + 60_000)),
        ),
      ),
  );
  let started = 0;
  for (const m of due) {
    if (m.startsAt && now.getTime() - m.startsAt.getTime() > 30 * 60_000) {
      await update(ctx.tenantId, m.id, { status: "failed", error: "Missed: the meeting started over 30 minutes ago" });
      continue;
    }
    void runMeeting(ctx, m.id, st.maxMinutes ?? 120);
    started++;
  }
  return { queued, started };
}

export function startCalendarLoop() {
  const gl = globalThis as unknown as { __izMeetCal?: NodeJS.Timeout };
  if (gl.__izMeetCal || process.env.MEET_CALENDAR_LOOP === "0") return;
  gl.__izMeetCal = setInterval(
    async () => {
      try {
        const rows = (await db().execute(sql`SELECT tenant_id, user_id FROM meeting_calendar_tenants()`)).rows as {
          tenant_id: string;
          user_id: string;
        }[];
        for (const r of rows) {
          const ctx = await ctxFor(r.tenant_id, r.user_id);
          if (ctx) await scanCalendar(ctx).catch(() => {});
        }
      } catch {}
    },
    Number(process.env.MEET_CALENDAR_INTERVAL_MS ?? 60_000),
  );
  gl.__izMeetCal.unref();
}
