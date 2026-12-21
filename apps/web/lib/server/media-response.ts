/**
 * Serve a stored audio/video/picture with HTTP Range support. Safari only plays <audio>/<video> whose server answers
 * byte ranges with 206; without it the player shows but never starts (the Voice "sample doesn't play" report).
 */
export function mediaResponse(req: Request, data: Uint8Array, headers: Record<string, string>): Response {
  const size = data.length;
  const base = { ...headers, "accept-ranges": "bytes" };
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get("range") ?? "");
  if (!m || (m[1] === "" && m[2] === "")) {
    return new Response(new Uint8Array(data), { headers: { ...base, "content-length": String(size) } });
  }
  let start: number;
  let end: number;
  if (m[1] === "") {
    start = Math.max(0, size - Number(m[2]));
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start >= size || start > end) {
    return new Response(null, { status: 416, headers: { ...base, "content-range": `bytes */${size}` } });
  }
  return new Response(new Uint8Array(data.subarray(start, end + 1)), {
    status: 206,
    headers: { ...base, "content-range": `bytes ${start}-${end}/${size}`, "content-length": String(end - start + 1) },
  });
}
