import { loadConfig } from "@inferazo/core";
import { apiDocsHtml, openApiSpec } from "@/lib/openapi";

export const dynamic = "force-dynamic";

/** A readable reference page for the public API, built from the OpenAPI description. No scripts. */
export function GET() {
  return new Response(apiDocsHtml(openApiSpec(loadConfig().appUrl)), {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
    },
  });
}
