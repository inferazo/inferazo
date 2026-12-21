import { loadConfig } from "@inferazo/core";
import { openApiSpec } from "@/lib/openapi";

export const dynamic = "force-dynamic";

/** The public API's OpenAPI 3.1 description (no sign-in needed: it holds no workspace data). */
export function GET() {
  return Response.json(openApiSpec(loadConfig().appUrl), { headers: { "access-control-allow-origin": "*" } });
}
