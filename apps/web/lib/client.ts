"use client";

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
  }
}

/** What a person sees when the browser could not reach the server at all (fetch's "Failed to fetch" TypeError). */
export const OFFLINE_MESSAGE = "Couldn't reach the server. Check your connection and try again.";

export async function api<T = any>(path: string, init?: RequestInit & { json?: unknown }): Promise<T> {
  const { json, ...rest } = init ?? {};
  const req = () =>
    fetch(path, {
      ...rest,
      headers: json !== undefined ? { "content-type": "application/json", ...(rest.headers ?? {}) } : rest.headers,
      body: json !== undefined ? JSON.stringify(json) : rest.body,
    });
  const method = (rest.method ?? "GET").toUpperCase();
  let res: Response;
  try {
    res = await req();
  } catch (e) {
    if (rest.signal?.aborted) throw e;
    // A network failure (no reply at all). Reads are safe to try once more; anything that changes data is not,
    // because the first request may have reached the server.
    if (method !== "GET" && method !== "HEAD") throw new ApiError(OFFLINE_MESSAGE, 0, "network");
    try {
      res = await req();
    } catch {
      throw new ApiError(OFFLINE_MESSAGE, 0, "network");
    }
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(body.error ?? `Request failed (${res.status})`, res.status, body.code);
  return body as T;
}

/** Date and time in the viewer's locale, with the time zone ("Dec 31, 2026, 7:20 AM GMT+3"). */
export function fmtDate(v: string | Date | null | undefined): string {
  if (!v) return "—";
  return new Date(v).toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });
}

/** Date only, day first ("31 Dec 2026"), for dates where the time of day does not matter. */
export function fmtDay(v: string | Date | null | undefined): string {
  if (!v) return "—";
  return new Date(v).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
}

/** "1 call", "0 calls", "3 replies": a count with the right singular or plural noun. */
export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

export function usd(v: number | null | undefined): string {
  if (v === null || v === undefined) return "—";
  return `$${Number(v).toFixed(v < 0.01 && v > 0 ? 5 : 2)}`;
}

/**
 * POST JSON and read the server-sent events that come back, calling `on(event, data)` for each. A JSON error reply
 * (validation before the stream starts) throws ApiError like api() does.
 */
export async function postSse(
  path: string,
  json: unknown,
  on: (event: string, data: any) => void,
  init: { signal?: AbortSignal; fetch?: typeof fetch } = {},
): Promise<void> {
  const res = await (init.fetch ?? fetch)(path, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "text/event-stream" },
    body: JSON.stringify(json),
    signal: init.signal,
  });
  if (!res.ok || !res.body) {
    const body = await res.json().catch(() => ({}));
    throw new ApiError(body.error ?? `Request failed (${res.status})`, res.status, body.code);
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const flush = (block: string) => {
    let event = "message";
    const data: string[] = [];
    for (const l of block.split("\n")) {
      if (l.startsWith("event:")) event = l.slice(6).trim();
      else if (l.startsWith("data:")) data.push(l.slice(5).trimStart());
    }
    if (!data.length) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(data.join("\n"));
    } catch {
      parsed = data.join("\n");
    }
    on(event, parsed);
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i = buf.indexOf("\n\n");
    while (i >= 0) {
      flush(buf.slice(0, i));
      buf = buf.slice(i + 2);
      i = buf.indexOf("\n\n");
    }
  }
  if (buf.trim()) flush(buf);
}
