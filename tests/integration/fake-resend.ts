import http from "node:http";

/**
 * Stand-in for Resend's receiving API (no real account in tests): GET /emails/receiving/:id and its attachments list,
 * and the attachments' download URLs. Tests put a received email in with POST /__put/:id.
 */
export interface FakeResendEmail {
  email: Record<string, unknown>;
  attachments?: { filename: string; content_type: string; base64: string }[];
}

export async function startFakeResend(): Promise<{ url: string; close: () => Promise<void> }> {
  const store = new Map<string, FakeResendEmail>();
  const server = http.createServer(async (req, res) => {
    const send = (code: number, body: unknown) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const u = new URL(req.url ?? "/", "http://x");
    let m = /^\/__put\/([^/]+)$/.exec(u.pathname);
    if (req.method === "POST" && m) {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      store.set(m[1]!, JSON.parse(Buffer.concat(chunks).toString("utf8")));
      return send(200, { ok: true });
    }
    m = /^\/__download\/([^/]+)\/(\d+)$/.exec(u.pathname);
    if (m) {
      const a = store.get(m[1]!)?.attachments?.[Number(m[2])];
      if (!a) return send(404, {});
      res.writeHead(200, { "content-type": a.content_type });
      return res.end(Buffer.from(a.base64, "base64"));
    }
    if (req.headers.authorization !== "Bearer re_test_key") return send(401, { message: "bad key" });
    m = /^\/emails\/receiving\/([^/]+)(\/attachments)?$/.exec(u.pathname);
    const e = m ? store.get(decodeURIComponent(m[1]!)) : undefined;
    if (!m || !e) return send(404, { message: "not found" });
    if (m[2]) {
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      return send(200, {
        object: "list",
        has_more: false,
        data: (e.attachments ?? []).map((a, i) => ({
          id: `att-${i}`,
          filename: a.filename,
          size: Buffer.from(a.base64, "base64").byteLength,
          content_type: a.content_type,
          content_disposition: "attachment",
          content_id: null,
          download_url: `${base}/__download/${m![1]}/${i}`,
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        })),
      });
    }
    return send(200, { object: "email", id: m[1], ...e.email });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  return {
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    close: () => new Promise((r) => server.close(() => r())),
  };
}
