export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class MediaProviderError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "MediaProviderError";
  }
}

export interface Endpoint {
  baseUrl: string;
  apiKey?: string;
  fetch?: FetchLike;
  timeoutMs?: number;
}

export function trimBase(u: string): string {
  return u.replace(/\/+$/, "");
}

export async function call(
  e: Endpoint,
  path: string,
  init: RequestInit & { timeoutMs?: number } = {},
): Promise<Response> {
  const f = e.fetch ?? fetch;
  const headers = new Headers(init.headers);
  if (e.apiKey) headers.set("authorization", `Bearer ${e.apiKey}`);
  let res: Response;
  try {
    res = await f(`${trimBase(e.baseUrl)}${path}`, {
      ...init,
      headers,
      signal: AbortSignal.timeout(init.timeoutMs ?? e.timeoutMs ?? 60_000),
    });
  } catch (x) {
    throw new MediaProviderError(`The media service did not answer: ${(x as Error).message}`);
  }
  if (!res.ok) {
    const t = await res.text().catch(() => "");
    throw new MediaProviderError(`The media service said ${res.status}: ${t.slice(0, 200)}`, res.status);
  }
  return res;
}

export async function listModelIds(e: Endpoint): Promise<string[]> {
  const r = await call(e, "/models", { timeoutMs: 10_000 });
  const j = (await r.json()) as { data?: { id: string }[] } | { id: string }[];
  const arr = Array.isArray(j) ? j : (j.data ?? []);
  return arr.map((m) => String(m.id)).filter(Boolean);
}

export interface Output {
  bytes: Uint8Array;
  mime: string;
}

export function sniffMime(b: Uint8Array, fallback: string): string {
  if (b[0] === 0x89 && b[1] === 0x50) return "image/png";
  if (b[0] === 0xff && b[1] === 0xd8) return "image/jpeg";
  if (b[0] === 0x52 && b[1] === 0x49 && b[8] === 0x57) {
    if (b[9] === 0x45 && b[10] === 0x42) return "image/webp";
    if (b[9] === 0x41 && b[10] === 0x56) return "audio/wav";
  }
  if (b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) return "video/mp4";
  if (b[0] === 0x1a && b[1] === 0x45) return "video/webm";
  if ((b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) || (b[0] === 0xff && (b[1] ?? 0) >= 0xe0)) return "audio/mpeg";
  return fallback;
}
