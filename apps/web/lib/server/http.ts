import { log, SYSTEM_TENANT } from "@inferazo/core";
import { runRequestScope } from "@inferazo/db";
import { ModelCallError, ModelNoAnswerError, SpendCapReachedError, SpendLimitReachedError } from "@inferazo/models";
import { ParserError } from "@inferazo/rag";

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

export const notFound = () => new HttpError(404, "Not found");

export function json(data: unknown, status = 200): Response {
  return Response.json(data, { status, headers: { "cache-control": "no-store" } });
}

/** What a route answers for an error: typed errors become their own message and code; anything else a logged 500. */
export function errorPayload(e: unknown): { status: number; body: { error: string; code?: string } } {
  if (e instanceof HttpError) return { status: e.status, body: { error: e.message, code: e.code } };
  if (e instanceof SpendLimitReachedError)
    return { status: 402, body: { error: e.message, code: "spend_limit_reached" } };
  if (e instanceof SpendCapReachedError) return { status: 402, body: { error: e.message, code: "spend_cap_reached" } };
  if (e instanceof ParserError)
    return { status: e.status === 415 ? 415 : 422, body: { error: e.message, code: "parse_failed" } };
  if (e instanceof ModelNoAnswerError) {
    log.warn("model returned no answer", { tenant_id: SYSTEM_TENANT, error: e.message });
    return {
      status: 502,
      body: { error: `${e.message}. Try again, or ask an admin to check Model sources.`, code: "model_no_answer" },
    };
  }
  if (e instanceof ModelCallError) {
    log.warn("model call failed", { tenant_id: SYSTEM_TENANT, error: e.message });
    return {
      status: 502,
      body: {
        error: "The model server did not answer. Try again, or ask an admin to check Model sources.",
        code: "model_error",
      },
    };
  }
  log.error("unhandled route error", {
    tenant_id: SYSTEM_TENANT,
    error: (e as Error)?.message,
    stack: (e as Error)?.stack,
  });
  return { status: 500, body: { error: "Internal error" } };
}

/** Wrap a route handler: typed errors become JSON responses; anything else is a logged 500. */
export function handle<A extends unknown[]>(fn: (req: Request, ...a: A) => Promise<Response>) {
  // Each request gets its own space scope (@inferazo/db spaces.ts), which requireTenant() limits to the person's
  // current space: every withTenant() transaction of the request then runs under that space's RLS.
  return (req: Request, ...a: A): Promise<Response> => runRequestScope(() => handleInScope(fn, req, ...a));
}

async function handleInScope<A extends unknown[]>(
  fn: (req: Request, ...a: A) => Promise<Response>,
  req: Request,
  ...a: A
): Promise<Response> {
  try {
    return await fn(req, ...a);
  } catch (e) {
    const { status, body } = errorPayload(e);
    // A 502 or 504 from us reaches the browser as Cloudflare's own "Bad gateway" page, without our message (seen
    // live 21 Dec 2026 on a failed invite email and a page the model did not build). Our "something behind us
    // failed" errors go out as 424 with the same JSON; a real gateway failure is still 502/504 from the proxy.
    return json(body, status === 502 || status === 504 ? 424 : status);
  }
}

export async function readJson<T>(req: Request): Promise<T> {
  try {
    return (await req.json()) as T;
  } catch {
    throw new HttpError(400, "Body must be JSON");
  }
}
