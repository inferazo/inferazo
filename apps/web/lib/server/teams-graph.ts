import { scribeAudioKey, tenantLogger } from "@inferazo/core";
import { logActivity, meetingSessions, withTenant } from "@inferazo/db";
import { and, eq } from "drizzle-orm";
import type { TenantContext } from "./context";
import { assertRunsHere, getFeature, getFeatureSecrets } from "./features";
import { HttpError } from "./http";
import { createScribeNote, MAX_AUDIO_BYTES } from "./scribe";
import { db, files } from "./services";

/**
 * Teams through Microsoft's official route (docs/meetings.md): the customer's own Entra app reads a meeting's
 * transcript (or, when there is none, its recording) from Microsoft Graph after the meeting, and Scribe writes the
 * note. Nothing joins the meeting, so nothing has to be reachable from the internet and no Windows media bot is
 * needed: only outbound HTTPS to login.microsoftonline.com and graph.microsoft.com with the app's own credentials
 * (client credentials flow; the secret is kept sealed in feature_settings and is sent only to Microsoft's token URL).
 *
 * Works for meetings organised by people in the customer's own Microsoft 365 directory, when someone in the meeting
 * started transcription or recording (Teams shows everyone the banner), and only for organisers the tenant's
 * application access policy covers.
 */
export interface TeamsGraphConfig {
  directoryId: string;
  clientId: string;
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const loginBase = () => (process.env.MEET_MS_LOGIN_URL || "https://login.microsoftonline.com").replace(/\/+$/, "");
const graphBase = () => (process.env.MEET_GRAPH_URL || "https://graph.microsoft.com/v1.0").replace(/\/+$/, "");

export const GRAPH_PERMISSIONS = [
  "OnlineMeetings.Read.All",
  "OnlineMeetingTranscript.Read.All",
  "OnlineMeetingRecording.Read.All",
];

export function checkGraphConfig(b: { directoryId?: unknown; clientId?: unknown }): TeamsGraphConfig {
  const directoryId = String(b.directoryId ?? "").trim();
  const clientId = String(b.clientId ?? "").trim();
  if (!GUID.test(directoryId))
    throw new HttpError(400, "Directory (tenant) ID looks like 00000000-0000-0000-0000-000000000000");
  if (!GUID.test(clientId))
    throw new HttpError(400, "Application (client) ID looks like 00000000-0000-0000-0000-000000000000");
  return { directoryId, clientId };
}

/** An app-only Graph token. Microsoft's own words are passed on when it refuses (wrong secret, expired secret). */
export async function graphToken(c: TeamsGraphConfig, secret: string, f: typeof fetch = fetch): Promise<string> {
  let r: Response;
  try {
    r = await f(`${loginBase()}/${c.directoryId}/oauth2/v2.0/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: c.clientId,
        client_secret: secret,
        scope: "https://graph.microsoft.com/.default",
      }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new HttpError(502, "Microsoft's sign-in service could not be reached from this server", "graph_unreachable");
  }
  const b = (await r.json().catch(() => ({}))) as { access_token?: string; error_description?: string };
  if (!r.ok || !b.access_token)
    throw new HttpError(
      400,
      `Microsoft refused the app's sign-in: ${String(b.error_description ?? r.status)
        .split("\n")[0]!
        .slice(0, 200)}. Check the directory ID, the client ID and the secret (secrets expire).`,
      "graph_sign_in",
    );
  return b.access_token;
}

export class GraphError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function graph(token: string, pathAndQuery: string, f: typeof fetch = fetch): Promise<Response> {
  const r = await f(`${graphBase()}${pathAndQuery}`, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(120_000),
  });
  if (r.status === 401 || r.status === 403)
    throw new GraphError(
      r.status,
      `Microsoft Graph refused (${r.status}). The app needs admin consent for ${GRAPH_PERMISSIONS.join(", ")}, and the Teams application access policy must cover the organiser.`,
    );
  return r;
}

export interface TeamsCue {
  start: number;
  end: number;
  speaker: string;
  text: string;
}

const secs = (t: string) => {
  const p = t.trim().split(":").map(Number);
  return p.length === 3 ? p[0]! * 3600 + p[1]! * 60 + p[2]! : p[0]! * 60 + (p[1] ?? 0);
};

/** Teams' WebVTT transcript: cues with <v Speaker Name>words</v>. Consecutive cues by one speaker are joined. */
export function parseTeamsVtt(vtt: string): TeamsCue[] {
  const out: TeamsCue[] = [];
  const blocks = vtt.replace(/\r/g, "").split(/\n{2,}/);
  for (const b of blocks) {
    const lines = b.split("\n").filter(Boolean);
    const at = lines.findIndex((l) => l.includes("-->"));
    if (at < 0) continue;
    const m = /([\d:.]+)\s*-->\s*([\d:.]+)/.exec(lines[at]!);
    if (!m) continue;
    const body = lines.slice(at + 1).join(" ");
    const v = /<v\s+([^>]+)>/.exec(body);
    const text = body
      .replace(/<[^>]+>/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!text) continue;
    const cue = { start: secs(m[1]!), end: secs(m[2]!), speaker: (v?.[1] ?? "").trim().slice(0, 80), text };
    const last = out.at(-1);
    if (last && last.speaker === cue.speaker && cue.start - last.end < 2 && last.text.length < 600) {
      last.text += ` ${cue.text}`;
      last.end = cue.end;
    } else out.push(cue);
  }
  return out;
}

export interface TeamsContent {
  subject: string;
  kind: "transcript" | "recording";
  cues?: TeamsCue[];
  recording?: Uint8Array;
}

const NOT_READY =
  "Teams has no transcript or recording for this meeting. Someone in the meeting has to start transcription or recording; they appear here a few minutes after the meeting ends.";

/** Find the meeting by its join link among the organiser's meetings, then its newest transcript, else recording. */
export async function fetchTeamsMeeting(
  token: string,
  organiser: string,
  joinUrl: string,
  f: typeof fetch = fetch,
): Promise<TeamsContent> {
  const who = encodeURIComponent(organiser);
  const filter = encodeURIComponent(`JoinWebUrl eq '${joinUrl.replace(/'/g, "''")}'`);
  const found = await graph(token, `/users/${who}/onlineMeetings?$filter=${filter}`, f);
  const list = found.ok ? ((await found.json()) as { value?: { id: string; subject?: string }[] }) : { value: [] };
  const meeting = list.value?.[0];
  if (!meeting)
    throw new GraphError(
      404,
      `Microsoft found no meeting with this link organised by ${organiser}. Use the organiser's sign-in address and the full join link.`,
    );
  const base = `/users/${who}/onlineMeetings/${encodeURIComponent(meeting.id)}`;
  const newest = async (what: "transcripts" | "recordings") => {
    const r = await graph(token, `${base}/${what}`, f);
    if (!r.ok) return null;
    const v = ((await r.json()) as { value?: { id: string; createdDateTime?: string }[] }).value ?? [];
    return v.sort((a, b) => String(b.createdDateTime).localeCompare(String(a.createdDateTime)))[0] ?? null;
  };
  const subject = String(meeting.subject ?? "").slice(0, 120);
  const t = await newest("transcripts");
  if (t) {
    const r = await graph(token, `${base}/transcripts/${encodeURIComponent(t.id)}/content?$format=text/vtt`, f);
    if (r.ok) {
      const cues = parseTeamsVtt(await r.text());
      if (cues.length) return { subject, kind: "transcript", cues };
    }
  }
  const rec = await newest("recordings");
  if (rec) {
    const r = await graph(token, `${base}/recordings/${encodeURIComponent(rec.id)}/content`, f);
    if (r.ok) {
      if (Number(r.headers.get("content-length") ?? 0) > MAX_AUDIO_BYTES)
        throw new GraphError(413, "The Teams recording is over 500 MB. Turn transcription on in Teams instead.");
      const bytes = new Uint8Array(await r.arrayBuffer());
      if (bytes.length > MAX_AUDIO_BYTES)
        throw new GraphError(413, "The Teams recording is over 500 MB. Turn transcription on in Teams instead.");
      if (bytes.length > 1000) return { subject, kind: "recording", recording: bytes };
    }
  }
  throw new GraphError(409, NOT_READY);
}

export async function teamsGraphSettings(ctx: TenantContext) {
  return withTenant(db(), ctx.tenantId, async (tx) => {
    const cfg = (await getFeature<{ teamsGraph?: TeamsGraphConfig | null }>(tx, ctx.tenantId, "meetings")).config
      .teamsGraph;
    const secret = (await getFeatureSecrets(tx, ctx.tenantId, "meetings"))?.teamsGraphSecret;
    return { cfg: cfg ?? null, secret: secret ?? null };
  });
}

async function update(tenantId: string, id: string, set: Partial<typeof meetingSessions.$inferInsert>) {
  await withTenant(db(), tenantId, (tx) =>
    tx
      .update(meetingSessions)
      .set(set)
      .where(and(eq(meetingSessions.tenantId, tenantId), eq(meetingSessions.id, id))),
  );
}

/**
 * A person asks for the notes of a Teams meeting that was transcribed or recorded in Teams: { url, organiser,
 * title?, consent: true }. The fetch runs in the background; the meeting list shows how it went.
 */
export async function startTeamsFetch(
  ctx: TenantContext,
  b: { url?: unknown; organiser?: unknown; title?: unknown; consent?: unknown },
) {
  assertRunsHere("meetings");
  const { cfg, secret } = await teamsGraphSettings(ctx);
  if (!cfg || !secret)
    throw new HttpError(403, "An admin has not connected Microsoft Teams (Graph) yet", "teams_graph_off");
  if (b.consent !== true)
    throw new HttpError(
      400,
      "Confirm the meeting was transcribed or recorded in Teams with everyone's knowledge",
      "consent",
    );
  let u: URL;
  try {
    u = new URL(String(b.url ?? "").trim());
  } catch {
    throw new HttpError(400, "Paste the Teams meeting's join link (https://teams.microsoft.com/…)");
  }
  if (u.protocol !== "https:" || !/(^|\.)teams\.(microsoft|live)\.com$/i.test(u.hostname))
    throw new HttpError(400, "Paste the Teams meeting's join link (https://teams.microsoft.com/…)");
  const organiser = String(b.organiser ?? "").trim();
  if (!GUID.test(organiser) && !/^[^\s@/?#']{1,64}@[a-z0-9.-]{3,190}$/i.test(organiser))
    throw new HttpError(400, "Give the organiser's Microsoft 365 sign-in address (name@company.com)");
  const id = crypto.randomUUID();
  const title = String(b.title ?? "")
    .trim()
    .slice(0, 120);
  await withTenant(db(), ctx.tenantId, async (tx) => {
    await tx.insert(meetingSessions).values({
      id,
      tenantId: ctx.tenantId,
      createdBy: ctx.userId,
      url: u.toString(),
      platform: "teams",
      title: title || "Teams meeting",
      source: "graph",
      status: "fetching",
    });
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "scribe.teams_fetch",
      targetType: "meeting",
      targetId: id,
      detail: { organiser, consent: "transcribed or recorded in Teams with everyone's knowledge" },
    });
  });
  void runTeamsFetch(ctx, id, cfg, secret, organiser, u.toString(), title);
  return { id, platform: "teams", status: "fetching" };
}

export async function runTeamsFetch(
  ctx: TenantContext,
  id: string,
  cfg: TeamsGraphConfig,
  secret: string,
  organiser: string,
  url: string,
  title: string,
) {
  try {
    const token = await graphToken(cfg, secret);
    const got = await fetchTeamsMeeting(token, organiser, url);
    const noteId = crypto.randomUUID();
    const name = title || got.subject || "Teams meeting";
    if (got.kind === "transcript") {
      const cues = got.cues!;
      const line = (c: TeamsCue) => (c.speaker ? `${c.speaker}: ${c.text}` : c.text);
      const transcript = cues.map(line).join("\n").slice(0, 600_000);
      await createScribeNote(ctx, {
        id: noteId,
        title: name,
        source: "upload",
        filename: "teams-transcript.vtt",
        mime: "text/vtt",
        size: transcript.length,
        template: "meeting",
        transcript: {
          text: transcript,
          segments: cues.map((c) => ({ start: c.start, end: c.end, text: line(c) })),
          durationS: Math.round(cues.at(-1)?.end ?? 0),
          model: "Teams transcript",
        },
      });
    } else {
      await files().put(ctx.tenantId, scribeAudioKey(ctx.tenantId, noteId), got.recording!);
      await createScribeNote(ctx, {
        id: noteId,
        title: name,
        source: "upload",
        filename: "teams-recording.mp4",
        mime: "video/mp4",
        size: got.recording!.length,
        template: "meeting",
      });
    }
    const speakers = [...new Set((got.cues ?? []).map((c) => c.speaker).filter(Boolean))].slice(0, 200);
    await update(ctx.tenantId, id, {
      status: "done",
      title: name,
      participants: speakers,
      scribeNoteId: noteId,
      endedAt: new Date(),
    });
  } catch (e) {
    const plain = e instanceof GraphError || e instanceof HttpError;
    if (!plain) tenantLogger(ctx.tenantId).warn("teams graph fetch failed", { error: (e as Error).message });
    await update(ctx.tenantId, id, {
      status: "failed",
      error: plain ? (e as Error).message.slice(0, 400) : "Microsoft Graph could not be reached from this server",
      endedAt: new Date(),
    }).catch(() => {});
  }
}
