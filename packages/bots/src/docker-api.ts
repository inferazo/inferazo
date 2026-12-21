import http from "node:http";

/**
 * A small Docker Engine API client over a unix socket. In production that socket is the Docker socket proxy
 * (packages/docker-proxy), never the real one. Its own module so the web app (coding agent, agent computers) can
 * use it without loading the bot runner.
 */
export class DockerApi {
  constructor(readonly socketPath = dockerSocket()) {}

  request(method: string, path: string, body?: unknown, timeoutMs = 30_000): Promise<{ status: number; body: Buffer }> {
    return new Promise((resolve, reject) => {
      const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const req = http.request(
        {
          socketPath: this.socketPath,
          path,
          method,
          headers: data ? { "content-type": "application/json", "content-length": data.length } : {},
          timeout: timeoutMs,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }));
        },
      );
      req.on("timeout", () => req.destroy(new Error(`docker ${method} ${path} timed out`)));
      req.on("error", reject);
      if (data) req.write(data);
      req.end();
    });
  }

  async json<T = any>(method: string, path: string, body?: unknown, timeoutMs?: number): Promise<T> {
    const r = await this.request(method, path, body, timeoutMs);
    if (r.status >= 300) throw new Error(`docker ${method} ${path}: ${r.status} ${r.body.toString().slice(0, 300)}`);
    return (r.body.length ? JSON.parse(r.body.toString()) : {}) as T;
  }

  /** Docker's multiplexed log stream: 8-byte headers, then payload. */
  static demux(buf: Buffer): string {
    let out = "";
    let i = 0;
    while (i + 8 <= buf.length) {
      const len = buf.readUInt32BE(i + 4);
      out += buf.subarray(i + 8, i + 8 + len).toString("utf8");
      i += 8 + len;
    }
    return out || buf.toString("utf8");
  }
}

export function dockerSocket(): string {
  const h = process.env.DOCKER_HOST;
  if (h?.startsWith("unix://")) return h.slice("unix://".length);
  return "/var/run/docker.sock";
}
