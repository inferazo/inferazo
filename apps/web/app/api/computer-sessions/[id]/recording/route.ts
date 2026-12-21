import { recordingFile } from "@/lib/server/computer-sessions";
import { requireTenant } from "@/lib/server/context";
import { handle } from "@/lib/server/http";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

/** The session's screen recording (MP4). Answers byte ranges so the player can seek. */
export const GET = handle(async (req, { params }: P) => {
  const buf = await recordingFile(await requireTenant(req), (await params).id);
  const base = { "content-type": "video/mp4", "accept-ranges": "bytes", "cache-control": "private, no-store" };
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get("range") ?? "");
  if (m && (m[1] || m[2])) {
    const start = m[1] ? Number(m[1]) : Math.max(0, buf.length - Number(m[2]));
    const end = m[1] && m[2] ? Math.min(Number(m[2]), buf.length - 1) : buf.length - 1;
    if (start >= buf.length || start > end) {
      return new Response(null, { status: 416, headers: { ...base, "content-range": `bytes */${buf.length}` } });
    }
    return new Response(new Uint8Array(buf.subarray(start, end + 1)), {
      status: 206,
      headers: {
        ...base,
        "content-range": `bytes ${start}-${end}/${buf.length}`,
        "content-length": String(end - start + 1),
      },
    });
  }
  return new Response(new Uint8Array(buf), { headers: { ...base, "content-length": String(buf.length) } });
});
