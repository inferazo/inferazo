import { loadConfig } from "@inferazo/core";
import { cloudDeskAccounts, computers, organization, withTenant } from "@inferazo/db";
import type { DeskReply, DeskSession } from "@inferazo/gateway";
import { and, eq, like } from "drizzle-orm";
import type { TenantContext } from "../context";
import type { DeskFile, DeskRequest, DeskRunner, DeskSpec } from "../desk";
import { sealFor, unsealFor } from "../features";
import { HttpError } from "../http";
import { db } from "../services";

/**
 * Cloud desktops, the install's side (docs/cloud-desktops.md). Settings → Bot's computer → Desktops: "This server"
 * or "Inferazo Cloud desktops". Linking trades a pair code (made in the cloud workspace) for a token, kept sealed
 * with the install's key. With cloud desktops chosen, the desk runner (desk.ts) starts this workspace's desktops on
 * the cloud through RemoteDeskRunner; the agent loop, the model, chats, files and the Vault stay here. What passes
 * through the cloud: the pages the bot opens and the screens; a saved password only while it is being filled.
 */

const RECORD_ID = "cloud-desk-link";

export function defaultCloudUrl(): string {
  return (process.env.CLOUD_DESKS_URL ?? "https://app.inferazo.com").replace(/\/+$/, "");
}

function cleanCloudUrl(raw: unknown): string {
  const s = String(raw ?? "").trim() || defaultCloudUrl();
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw new HttpError(400, "That is not a web address");
  }
  if (u.protocol !== "https:" && !(u.protocol === "http:" && process.env.CLOUD_DESKS_ALLOW_HTTP === "1"))
    throw new HttpError(400, "The cloud address must start with https://");
  return u.origin;
}

function assertInstall() {
  if (loadConfig().mode === "saas") throw new HttpError(404, "Cloud desktops are for your own server");
}

function assertAdmin(ctx: TenantContext) {
  if (ctx.role !== "owner" && ctx.role !== "admin") throw new HttpError(403, "Only an owner or admin can do this");
}

export interface CloudLink {
  url: string;
  token: string;
  /** Keep sign-ins (the browser profile) on the cloud desktops. */
  keepSignIns?: boolean;
}

const g = globalThis as { __izCloudLink?: Map<string, { at: number; link: CloudLink | null; useCloud: boolean }> };

export function forgetCloudLink(tenantId: string) {
  g.__izCloudLink?.delete(tenantId);
}

async function accountRow(tenantId: string) {
  const [r] = await withTenant(db(), tenantId, (tx) =>
    tx.select().from(cloudDeskAccounts).where(eq(cloudDeskAccounts.tenantId, tenantId)),
  );
  return r ?? null;
}

/** The workspace's cloud link when it chose cloud desktops (5 s cache), else null. Never on the hosted service. */
export async function cloudLinkFor(tenantId: string): Promise<CloudLink | null> {
  if (loadConfig().mode === "saas") return null;
  g.__izCloudLink ??= new Map();
  const hit = g.__izCloudLink.get(tenantId);
  if (hit && Date.now() - hit.at < 5000) return hit.useCloud ? hit.link : null;
  const r = await accountRow(tenantId).catch(() => null);
  const link = r
    ? { url: r.cloudUrl, token: unsealFor<string>(tenantId, RECORD_ID, r.tokenEnc), keepSignIns: r.keepSignIns }
    : null;
  g.__izCloudLink.set(tenantId, { at: Date.now(), link, useCloud: !!r?.useCloud });
  return r?.useCloud ? link : null;
}

/** The link whatever the Desktops choice (calls on a cloud desktop that is still running after a switch back). */
export async function cloudLinkAny(tenantId: string): Promise<CloudLink | null> {
  return linkAny(tenantId);
}

async function linkAny(tenantId: string): Promise<CloudLink | null> {
  const r = await accountRow(tenantId);
  return r
    ? { url: r.cloudUrl, token: unsealFor<string>(tenantId, RECORD_ID, r.tokenEnc), keepSignIns: r.keepSignIns }
    : null;
}

/** One authenticated call to the cloud's desk API. Errors carry the cloud's message (402 hours, 409 busy…). */
export async function cloudCall(
  link: CloudLink,
  method: string,
  path: string,
  body?: unknown,
  opts: { raw?: boolean; timeoutMs?: number; headers?: Record<string, string> } = {},
): Promise<any> {
  const init: RequestInit & { duplex?: "half" } = {
    method,
    headers: {
      authorization: `Bearer ${link.token}`,
      ...(body !== undefined && !(body instanceof Uint8Array) && !isStream(body)
        ? { "content-type": "application/json" }
        : {}),
      ...opts.headers,
    },
    signal: AbortSignal.timeout(opts.timeoutMs ?? 120_000),
  };
  if (body instanceof Uint8Array) init.body = new Blob([new Uint8Array(body)]);
  else if (isStream(body)) {
    init.body = body as ReadableStream;
    init.duplex = "half";
  } else if (body !== undefined) init.body = JSON.stringify(body);
  let r: Response;
  try {
    r = await fetch(`${link.url}/api/cloud-desk/v1${path}`, init);
  } catch (e) {
    throw new HttpError(503, `app.inferazo.com did not answer: ${(e as Error).message.slice(0, 120)}`, "cloud_down");
  }
  if (!r.ok) {
    const j = (await r.json().catch(() => null)) as { error?: string; code?: string } | null;
    throw new HttpError(
      r.status === 401 ? 409 : r.status,
      j?.error ?? `app.inferazo.com answered ${r.status}`,
      j?.code ?? "cloud_error",
    );
  }
  return opts.raw ? r : r.json();
}

const isStream = (v: unknown) =>
  typeof v === "object" && v !== null && typeof (v as ReadableStream).getReader === "function";

// ---------------------------------------------------------------------------------------------------------------
// Settings → Bot's computer → Desktops

export async function cloudDeskSettings(ctx: TenantContext) {
  if (loadConfig().mode === "saas") return { available: false as const };
  const r = await accountRow(ctx.tenantId);
  let status: Record<string, unknown> | null = null;
  let error: string | null = null;
  if (r) {
    try {
      status = await cloudCall(
        { url: r.cloudUrl, token: unsealFor<string>(ctx.tenantId, RECORD_ID, r.tokenEnc) },
        "GET",
        "/status",
        undefined,
        { timeoutMs: 8000 },
      );
    } catch (e) {
      error = (e as Error).message;
    }
  }
  return {
    available: true as const,
    defaultCloudUrl: defaultCloudUrl(),
    // The desktop app's local install recorded "Use Inferazo Cloud desktops" (docs/desktop.md).
    suggested: process.env.DESKTOPS_PROVIDER === "cloud",
    linked: r
      ? {
          cloudUrl: r.cloudUrl,
          accountName: r.accountName,
          linkedAt: r.linkedAt,
          useCloud: r.useCloud,
          keepSignIns: r.keepSignIns,
          status,
          error,
        }
      : null,
  };
}

/** Link this workspace to an Inferazo Cloud account with a pair code made there. */
export async function linkCloud(ctx: TenantContext, b: { cloudUrl?: unknown; code?: unknown }) {
  assertInstall();
  assertAdmin(ctx);
  const url = cleanCloudUrl(b.cloudUrl);
  const [org] = await withTenant(db(), ctx.tenantId, (tx) =>
    tx.select({ name: organization.name }).from(organization).where(eq(organization.id, ctx.tenantId)),
  );
  let out: { token: string; linkId: string; accountName: string };
  try {
    const r = await fetch(`${url}/api/cloud-desk/v1/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: b.code, name: org?.name ?? "Server" }),
      signal: AbortSignal.timeout(15_000),
    });
    const j = (await r.json().catch(() => null)) as any;
    if (!r.ok)
      throw new HttpError(r.status === 402 ? 402 : 400, j?.error ?? `app.inferazo.com answered ${r.status}`, j?.code);
    out = j;
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(503, `Could not reach ${url}: ${(e as Error).message.slice(0, 120)}`, "cloud_down");
  }
  const tokenEnc = sealFor(ctx.tenantId, RECORD_ID, out.token);
  await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .insert(cloudDeskAccounts)
      .values({
        tenantId: ctx.tenantId,
        cloudUrl: url,
        linkId: out.linkId,
        tokenEnc,
        accountName: String(out.accountName ?? "app.inferazo.com").slice(0, 120),
        useCloud: true,
        linkedBy: ctx.userId,
      })
      .onConflictDoUpdate({
        target: cloudDeskAccounts.tenantId,
        set: {
          cloudUrl: url,
          linkId: out.linkId,
          tokenEnc,
          accountName: String(out.accountName ?? "app.inferazo.com").slice(0, 120),
          useCloud: true,
          linkedBy: ctx.userId,
          linkedAt: new Date(),
        },
      }),
  );
  forgetCloudLink(ctx.tenantId);
  await audit(ctx, "cloud_desk.link", { cloud: url });
  return cloudDeskSettings(ctx);
}

/** Desktops: this server (useCloud false) or Inferazo Cloud desktops (true); keep sign-ins there or not. */
export async function chooseDesktops(ctx: TenantContext, b: { useCloud?: unknown; keepSignIns?: unknown }) {
  assertInstall();
  assertAdmin(ctx);
  const r = await accountRow(ctx.tenantId);
  const set: { useCloud?: boolean; keepSignIns?: boolean } = {};
  if (typeof b.useCloud === "boolean") set.useCloud = b.useCloud;
  if (typeof b.keepSignIns === "boolean") set.keepSignIns = b.keepSignIns;
  if (!r && (set.useCloud || set.keepSignIns))
    throw new HttpError(409, "Link an app.inferazo.com account first", "not_linked");
  if (r && Object.keys(set).length)
    await withTenant(db(), ctx.tenantId, (tx) =>
      tx.update(cloudDeskAccounts).set(set).where(eq(cloudDeskAccounts.tenantId, ctx.tenantId)),
    );
  forgetCloudLink(ctx.tenantId);
  await audit(ctx, "cloud_desk.choose", set);
  return cloudDeskSettings(ctx);
}

/** Unlink: the cloud revokes the token (and deletes the desktops' homes there); this side forgets it. */
export async function unlinkCloud(ctx: TenantContext) {
  assertInstall();
  assertAdmin(ctx);
  const link = await linkAny(ctx.tenantId);
  if (link) await cloudCall(link, "DELETE", "/link").catch(() => null);
  await withTenant(db(), ctx.tenantId, async (tx) => {
    await tx.delete(cloudDeskAccounts).where(eq(cloudDeskAccounts.tenantId, ctx.tenantId));
    // The cloud stopped them: the computers here are offline now.
    await tx
      .update(computers)
      .set({ status: "stopped", containerId: null, doing: null, updatedAt: new Date() })
      .where(and(eq(computers.tenantId, ctx.tenantId), like(computers.containerId, "cloud:%")));
  });
  forgetCloudLink(ctx.tenantId);
  await audit(ctx, "cloud_desk.unlink", {});
  return cloudDeskSettings(ctx);
}

async function audit(ctx: TenantContext, action: string, detail: Record<string, unknown>) {
  const { audit: write } = await import("../admin");
  await write(ctx, action, "cloud_desk", "-", detail);
}

// ---------------------------------------------------------------------------------------------------------------
// The runner: a DeskRunner whose desktops live on Inferazo Cloud

/** Container ids of cloud desktops: cloud:<this workspace>:<the cloud's desk id>. */
export const CLOUD_PREFIX = "cloud:";

export function cloudContainerId(tenantId: string, deskId: string) {
  return `${CLOUD_PREFIX}${tenantId}:${deskId}`;
}

export function parseCloudContainer(id: string): { tenantId: string; deskId: string } | null {
  const m = /^cloud:([^:]+):([0-9a-f-]{36})$/.exec(id);
  return m?.[1] && m[2] ? { tenantId: m[1], deskId: m[2] } : null;
}

class RemoteSession implements DeskSession {
  constructor(
    private link: CloudLink,
    private deskId: string,
  ) {}
  async call(tool: string, args: Record<string, unknown>): Promise<DeskReply> {
    try {
      return (await cloudCall(this.link, "POST", `/desks/${this.deskId}/call`, { tool, args })) as DeskReply;
    } catch (e) {
      // The loop reads tool errors as text (a refused step, hours used up, a bot check): pass the cloud's words on.
      return { text: (e as Error).message, meta: { isError: true, code: (e as HttpError).code } };
    }
  }
}

/** The DeskRunner of one linked workspace. Volumes are the install's names; the cloud keeps its own. */
export class RemoteDeskRunner implements DeskRunner {
  readonly kind = "cloud" as const;
  constructor(
    private tenantId: string,
    private link: CloudLink,
  ) {}

  private id(containerId: string): string {
    const p = parseCloudContainer(containerId);
    if (!p) throw new Error("Not a cloud desktop");
    return p.deskId;
  }

  async start(s: DeskSpec) {
    const key =
      s.home?.volume ??
      `iz-desk-${s.computerId}`
        .toLowerCase()
        .replace(/[^a-z0-9-]/g, "-")
        .slice(0, 80);
    const out = await cloudCall(this.link, "POST", "/desks", {
      computerKey: key,
      name: s.name,
      homeUrl: s.homeUrl,
      allow: (s.policy?.allow ?? [...new Set((s.allow ?? []).map((u) => u.replace(/^https?:\/\//, "")))]).slice(0, 500),
      deny: (s.policy?.deny ?? s.deny ?? []).slice(0, 500),
      open: s.policy ? s.policy.open : !s.allow,
      record: s.record === true,
      maxSeconds: s.maxSeconds,
      downloads: s.downloads
        ? { maxFileBytes: s.downloads.maxFileBytes, types: s.downloads.types, quotaBytes: s.downloads.quotaBytes }
        : null,
      keepSignIns: s.home?.profile === true && this.link.keepSignIns === true,
      cookieHosts: s.policy?.cookieHosts ?? [],
      maintenance: s.maintenance === true,
    });
    return { containerId: cloudContainerId(this.tenantId, String(out.id)), ip: null };
  }
  async stop(containerId: string) {
    await cloudCall(this.link, "POST", `/desks/${this.id(containerId)}/stop`, {}).catch(() => null);
  }
  async running(containerId: string) {
    const r = await cloudCall(this.link, "GET", `/desks/${this.id(containerId)}`).catch(() => null);
    return r?.running === true;
  }
  async session(containerId: string): Promise<DeskSession> {
    return new RemoteSession(this.link, this.id(containerId));
  }
  async recording(containerId: string) {
    const r = (await cloudCall(this.link, "GET", `/desks/${this.id(containerId)}/recording`, undefined, {
      raw: true,
      timeoutMs: 300_000,
    }).catch(() => null)) as Response | null;
    if (!r || r.status === 204) return null;
    return Buffer.from(await r.arrayBuffer());
  }
  async readDownload(containerId: string, name: string, onChunk: (c: Buffer) => Promise<void>) {
    const r = (await cloudCall(
      this.link,
      "GET",
      `/desks/${this.id(containerId)}/downloads?name=${encodeURIComponent(name)}`,
      undefined,
      { raw: true, timeoutMs: 600_000 },
    )) as Response;
    let n = 0;
    if (!r.body) return 0;
    for await (const c of r.body as unknown as AsyncIterable<Uint8Array>) {
      n += c.length;
      await onChunk(Buffer.from(c));
    }
    return n;
  }
  async putUpload(containerId: string, name: string, data: Buffer) {
    const r = await cloudCall(
      this.link,
      "PUT",
      `/desks/${this.id(containerId)}/uploads?name=${encodeURIComponent(name)}`,
      new Uint8Array(data),
      { headers: { "content-type": "application/octet-stream" } },
    );
    return String(r.path);
  }
  // The cloud makes the home (with its plan's quota) when the desktop starts.
  async ensureHome() {}
  async removeHome(volume: string) {
    await cloudCall(this.link, "DELETE", `/homes/${encodeURIComponent(volume)}`).catch(() => null);
  }
  async homeSnapshot(containerId: string, onChunk: (c: Buffer) => Promise<void>) {
    return this.readStream(`/desks/${this.id(containerId)}/home`, onChunk);
  }
  private async readStream(path: string, onChunk: (c: Buffer) => Promise<void>) {
    const r = (await cloudCall(this.link, "GET", path, undefined, { raw: true, timeoutMs: 600_000 })) as Response;
    let n = 0;
    if (!r.body) return 0;
    for await (const c of r.body as unknown as AsyncIterable<Uint8Array>) {
      n += c.length;
      await onChunk(Buffer.from(c));
    }
    return n;
  }
  async homeRestore(containerId: string, chunks: AsyncIterable<Buffer>) {
    const parts: Buffer[] = [];
    for await (const c of chunks) parts.push(c);
    await cloudCall(this.link, "PUT", `/desks/${this.id(containerId)}/home`, new Uint8Array(Buffer.concat(parts)), {
      headers: { "content-type": "application/gzip" },
      timeoutMs: 600_000,
    });
  }
  async homeSize(containerId: string) {
    const r = await cloudCall(this.link, "GET", `/desks/${this.id(containerId)}/home-size`);
    return Number(r.bytes ?? 0);
  }
  async homeCleanApps(containerId: string) {
    await cloudCall(this.link, "POST", `/desks/${this.id(containerId)}/home-clean`, {});
  }
  async status(
    containerId: string,
    after: number,
  ): Promise<{ files: DeskFile[]; requests: DeskRequest[]; next: number }> {
    return cloudCall(this.link, "GET", `/desks/${this.id(containerId)}/status?after=${after}`).catch(() => ({
      files: [],
      requests: [],
      next: after,
    }));
  }
  async runCommand(): Promise<{ exitCode: number; timedOut: boolean }> {
    throw new HttpError(403, "The terminal is not available on cloud desktops", "no_terminal");
  }
  async viewLink(containerId: string, interactive: boolean): Promise<string> {
    const r = await cloudCall(this.link, "POST", `/desks/${this.id(containerId)}/view`, { interactive });
    return String(r.url);
  }
}
