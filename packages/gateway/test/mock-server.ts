import http from "node:http";

/**
 * A small stand-in HTTP server for one app's API (HubSpot, Jira, a CalDAV server…), so each connector is tested
 * without a real account. The test gives a handler; every request is recorded with its body (JSON when it parses,
 * else text). node:http only.
 */
export interface MockRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  body: any;
  raw: string;
  auth: string | null;
  headers: http.IncomingHttpHeaders;
}

export interface MockReply {
  status?: number;
  json?: unknown;
  text?: string;
  headers?: Record<string, string>;
}

export interface MockServer {
  url: string;
  requests: MockRequest[];
  close(): Promise<void>;
}

export async function startMock(handler: (r: MockRequest) => MockReply | Promise<MockReply>): Promise<MockServer> {
  const requests: MockRequest[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    let body: any = raw;
    try {
      body = raw ? JSON.parse(raw) : undefined;
    } catch {}
    const u = new URL(req.url ?? "/", "http://x");
    const r: MockRequest = {
      method: req.method ?? "GET",
      path: u.pathname,
      query: u.searchParams,
      body,
      raw,
      auth: req.headers.authorization ?? null,
      headers: req.headers,
    };
    requests.push(r);
    let out: MockReply;
    try {
      out = await handler(r);
    } catch (e) {
      out = { status: 500, json: { message: (e as Error).message } };
    }
    const headers = { ...(out.headers ?? {}) };
    if (out.json !== undefined && !headers["content-type"]) headers["content-type"] = "application/json";
    res.writeHead(out.status ?? 200, headers);
    res.end(out.json !== undefined ? JSON.stringify(out.json) : (out.text ?? ""));
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((ok) => server.close(() => ok())),
  };
}
