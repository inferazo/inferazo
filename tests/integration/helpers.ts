import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { openField } from "@inferazo/core";
import { type Db, loadKeyring } from "@inferazo/db";

/** A signed-in browser stand-in: keeps cookies, sends Origin like a browser does. */
export class Client {
  cookies = new Map<string, string>();
  /** Each stand-in browser gets its own client address, as separate people would (sign-in rate limits are per address). */
  readonly ip =
    `10.${Math.floor(Math.random() * 250) + 1}.${Math.floor(Math.random() * 250) + 1}.${Math.floor(Math.random() * 250) + 1}`;
  /** Extra headers on every request (e.g. the remote entry's mark, to act as someone outside the office). */
  extra: Record<string, string> = {};
  constructor(readonly base: string) {}

  cookieHeader(): string {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
  }

  absorb(res: Response) {
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(";");
      const i = pair?.indexOf("=") ?? -1;
      if (pair && i > 0) {
        const v = pair.slice(i + 1);
        if (v === "" || /max-age=0/i.test(c)) this.cookies.delete(pair.slice(0, i));
        else this.cookies.set(pair.slice(0, i), v);
      }
    }
  }

  async req(method: string, p: string, body?: unknown): Promise<Response> {
    const headers: Record<string, string> = {
      origin: this.base,
      cookie: this.cookieHeader(),
      "x-forwarded-for": this.ip,
      ...this.extra,
    };
    let payload: BodyInit | undefined;
    if (body instanceof FormData) payload = body;
    else if (body instanceof Uint8Array) {
      headers["content-type"] = "application/octet-stream";
      payload = new Uint8Array(body);
    } else if (body !== undefined) {
      headers["content-type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const res = await fetch(this.base + p, { method, headers, body: payload, redirect: "manual" });
    this.absorb(res);
    return res;
  }

  get = (p: string) => this.req("GET", p);
  post = (p: string, b?: unknown) => this.req("POST", p, b);
  patch = (p: string, b?: unknown) => this.req("PATCH", p, b);
  del = (p: string) => this.req("DELETE", p);
  put = (p: string, b?: unknown) => this.req("PUT", p, b);

  async json<T = any>(method: string, p: string, body?: unknown, expect = 200): Promise<T> {
    const r = await this.req(method, p, body);
    const text = await r.text();
    if (r.status !== expect)
      throw new Error(`${method} ${p} -> ${r.status} (expected ${expect}): ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : ({} as T);
  }
}

function latestLink(outbox: string, email: string, kind: RegExp): string | null {
  let files: string[] = [];
  try {
    files = readdirSync(outbox).sort();
  } catch {
    return null;
  }
  for (const f of files.reverse()) {
    const m = JSON.parse(readFileSync(path.join(outbox, f), "utf8"));
    if (m.to === email) {
      const link = kind.exec(m.text)?.[0];
      if (link) return link;
    }
  }
  return null;
}

/** Magic-link sign-in through the real API: request the link, read it from the test outbox, open it. */
export async function signIn(
  base: string,
  outbox: string,
  email: string,
  extra: Record<string, string> = {},
  from?: Client,
): Promise<Client> {
  const c = from ?? new Client(base);
  c.extra = { ...c.extra, ...extra };
  // Magic-link requests are rate-limited per client address (5 a minute); suites that sign many people in
  // from one address wait out the window the server names.
  let r = await c.post("/api/auth/sign-in/magic-link", { email, callbackURL: "/" });
  for (let i = 0; i < 2 && r.status === 429; i++) {
    const wait = Number(r.headers.get("x-retry-after") ?? r.headers.get("retry-after") ?? 60);
    await new Promise((ok) => setTimeout(ok, (Math.min(Math.max(wait, 1), 65) + 1) * 1000));
    r = await c.post("/api/auth/sign-in/magic-link", { email, callbackURL: "/" });
  }
  if (r.status !== 200) throw new Error(`magic link request failed: ${r.status} ${await r.text()}`);
  const link = latestLink(outbox, email, /https?:\/\/\S+magic-link\/verify\S+/);
  if (!link) throw new Error(`no magic link mailed to ${email}`);
  const v = await c.get(link.replace(base, ""));
  if (v.status >= 400) throw new Error(`verify failed ${v.status}`);
  const me = await c.get("/api/auth/get-session");
  const s = await me.json();
  if (!s?.user)
    throw new Error(
      `sign-in did not create a session (verify status ${v.status}, location ${v.headers.get("location")})`,
    );
  return c;
}

export function inviteLink(outbox: string, email: string): string | null {
  const l = latestLink(outbox, email, /accept-invite\?id=\S+/);
  return l ? decodeURIComponent(l.split("id=")[1] ?? "") : null;
}

export async function newTenant(base: string, outbox: string, email: string, name: string) {
  const c = await signIn(base, outbox, email);
  const t = await c.json("POST", "/api/onboarding", { name }, 201);
  return { c, tenantId: t.tenant.id as string };
}

export async function fakeRequests(fake: string): Promise<any[]> {
  return (await fetch(`${fake}/__requests`)).json() as Promise<any[]>;
}

export async function uploadFile(c: Client, file: string, name = path.basename(file)) {
  const fd = new FormData();
  fd.append("file", new Blob([readFileSync(file)]), name);
  return c.json("POST", "/api/documents", fd, 201);
}

export const FIX = path.resolve(
  path.dirname(new URL(import.meta.url).pathname),
  "../../services/parser/tests/fixtures",
);

/**
 * bot_runs rows read straight from the database, with their sealed text columns opened: content is encrypted at rest
 * (fec373b), so a raw `select` gives "e1:…" where the app reads plain text.
 */
export async function openRunRows<R extends Record<string, any>>(db: Db, rows: R[]): Promise<R[]> {
  const out: R[] = [];
  for (const r of rows) {
    const kr = await loadKeyring(db, r.tenant_id);
    const open = (col: string) => (typeof r[col] === "string" ? openField(kr, `bot_runs.${col}`, r[col]) : r[col]);
    out.push({ ...r, input: open("input"), result: open("result") });
  }
  return out;
}
