import {
  authLink,
  callDesk,
  deskHome,
  deskRecording,
  deskRunning,
  deskStatus,
  deskUpload,
  linkStatus,
  liveContainer,
  pair,
  removeHomeOf,
  startDesk,
  stopDesk,
  unlink,
  viewDesk,
} from "@/lib/server/cloud-desks/host";
import { localDeskRunner as deskRunner } from "@/lib/server/desk";
import { HttpError, handle, json, notFound } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ path: string[] }> };

/**
 * Inferazo Cloud's desk API for linked installs (docs/cloud-desktops.md), hosted service only. Every route but
 * /pair needs the install's link token (Authorization: Bearer izcd_...). lib/server/cloud-desks/host.ts decides.
 */

const MAX_UPLOAD = 200 * 1024 * 1024;

/** A response body fed by a producer that writes chunks (downloads, home snapshots), never whole in memory. */
function streamed(produce: (onChunk: (c: Buffer) => Promise<void>) => Promise<number>, type: string): Response {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const w = writable.getWriter();
  produce(async (c) => {
    await w.write(new Uint8Array(c));
  })
    .then(() => w.close())
    .catch((e) => w.abort(e));
  return new Response(readable, { headers: { "content-type": type, "cache-control": "no-store" } });
}

async function body<T>(req: Request): Promise<T> {
  return ((await req.json().catch(() => ({}))) ?? {}) as T;
}

const UUID = /^[0-9a-f-]{36}$/;

export const POST = handle(async (req, { params }: P) => {
  const p = (await params).path;
  if (p.length === 1 && p[0] === "pair") return json(await pair(await body(req)));
  const link = await authLink(req);
  if (p.length === 1 && p[0] === "desks") return json(await startDesk(link, await body(req)), 201);
  const [desks, id, op] = p;
  if (desks !== "desks" || !id || !UUID.test(id)) throw notFound();
  if (op === "call") return json(await callDesk(link, id, await body(req)));
  if (op === "stop") return json(await stopDesk(link, id));
  if (op === "view")
    return json(await viewDesk(link, id, (await body<{ interactive?: boolean }>(req)).interactive === true));
  if (op === "home-clean") return json(await deskHome(link, id, "clean"));
  throw notFound();
});

export const GET = handle(async (req, { params }: P) => {
  const p = (await params).path;
  const link = await authLink(req);
  if (p.length === 1 && p[0] === "status") return json(await linkStatus(link));
  const [desks, id, op] = p;
  if (desks !== "desks" || !id || !UUID.test(id)) throw notFound();
  if (!op) return json(await deskRunning(link, id));
  if (op === "status") return json(await deskStatus(link, id, Number(new URL(req.url).searchParams.get("after") ?? 0)));
  if (op === "home-size") return json(await deskHome(link, id, "size"));
  if (op === "recording") {
    const mp4 = await deskRecording(link, id);
    return mp4
      ? new Response(new Uint8Array(mp4), { headers: { "content-type": "video/mp4" } })
      : new Response(null, { status: 204 });
  }
  if (op === "downloads") {
    const name = new URL(req.url).searchParams.get("name") ?? "";
    if (!name || name.includes("/")) throw new HttpError(400, "Bad file name");
    const c = await liveContainer(link, id);
    return streamed((onChunk) => deskRunner().readDownload(c, name, onChunk), "application/octet-stream");
  }
  if (op === "home") {
    const c = await liveContainer(link, id);
    return streamed((onChunk) => deskRunner().homeSnapshot(c, onChunk), "application/gzip");
  }
  throw notFound();
});

export const PUT = handle(async (req, { params }: P) => {
  const p = (await params).path;
  const link = await authLink(req);
  const [desks, id, op] = p;
  if (desks !== "desks" || !id || !UUID.test(id)) throw notFound();
  const len = Number(req.headers.get("content-length") ?? 0);
  if (len > MAX_UPLOAD) throw new HttpError(413, "Too big");
  if (op === "uploads") {
    const name = new URL(req.url).searchParams.get("name") ?? "";
    if (!name || name.includes("/")) throw new HttpError(400, "Bad file name");
    return json(await deskUpload(link, id, name, Buffer.from(await req.arrayBuffer())));
  }
  if (op === "home") {
    const c = await liveContainer(link, id);
    const data = Buffer.from(await req.arrayBuffer());
    async function* one() {
      yield data;
    }
    await deskRunner().homeRestore(c, one());
    return json({ ok: true });
  }
  throw notFound();
});

export const DELETE = handle(async (req, { params }: P) => {
  const p = (await params).path;
  const link = await authLink(req);
  if (p.length === 1 && p[0] === "link")
    return json(await unlink(link.tenantId, link.linkId, `${link.name} (the server)`));
  if (p.length === 2 && p[0] === "homes" && p[1]) return json(await removeHomeOf(link, decodeURIComponent(p[1])));
  throw notFound();
});
