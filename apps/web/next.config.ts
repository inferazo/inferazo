import { existsSync } from "node:fs";
import path from "node:path";
import type { NextConfig } from "next";

// Development reads the repo-root .env (one file for the web app and `pnpm db:migrate`).
// Variables already set in the environment win; containers get theirs from compose.
const rootEnv = path.join(import.meta.dirname, "../../.env");
if (process.env.NODE_ENV !== "production" && existsSync(rootEnv)) process.loadEnvFile(rootEnv);

// Ask → Code previews: the in-process preview server's port (lib/server/codespace/preview.ts reads the same variable).
const previewPort = Number(process.env.CODE_PREVIEW_PORT ?? 3091);
// The desk proxy as the web container reaches it on the compose network (fixed at build time, like previewPort).
const deskProxy = process.env.DESK_PROXY_INTERNAL_URL ?? "http://desk-proxy:3090";

const config: NextConfig = {
  output: "standalone",
  outputFileTracingRoot: path.join(import.meta.dirname, "../.."),
  transpilePackages: [
    "@inferazo/auth",
    "@inferazo/bots",
    "@inferazo/core",
    "@inferazo/create",
    "@inferazo/data",
    "@inferazo/db",
    "@inferazo/desk",
    "@inferazo/docker-proxy",
    "@inferazo/gateway",
    "@inferazo/media",
    "@inferazo/models",
    "@inferazo/rag",
    "@inferazo/scribe",
    "@inferazo/terminal",
  ],
  serverExternalPackages: [
    "playwright-core",
    "pg",
    "mysql2",
    "node-sql-parser",
    "imapflow",
    "nodemailer",
    "mailparser",
    "@modelcontextprotocol/sdk",
  ],
  poweredByHeader: false,
  // Ask → Code previews live under /ask/code/preview/<id>/<key>/ and dev servers (Vite, Next) need the trailing slash
  // kept: Next's default 308 to the slash-less path would break relative URLs and loop with Vite's own redirect.
  skipTrailingSlashRedirect: true,
  // proxyTimeout: the code workspace preview (rewrite below) streams dev-server responses and live-reload events.
  experimental: { serverActions: { bodySizeLimit: "1mb" }, proxyTimeout: 600_000 },
  // Ask → Code previews: the in-process preview server (lib/server/codespace/preview.ts, started by
  // instrumentation.ts) on 127.0.0.1:CODE_PREVIEW_PORT. Next proxies HTTP and websocket upgrades (HMR) for
  // external rewrites, so previews need no nginx change. The port is fixed at build time (CODE_PREVIEW_PORT, 3091).
  async rewrites() {
    return {
      beforeFiles: [
        { source: "/ask/code/preview/:path*", destination: `http://127.0.0.1:${previewPort}/ask/code/preview/:path*` },
        // Agent computers' live screens and terminal (WebSockets) on an install with no reverse proxy in front, such
        // as the desktop app's "This computer" (http://localhost:3000): the web app forwards /desk/ to the desk proxy
        // (computers profile, service desk-proxy on the compose network). Behind nginx or Caddy, /desk/ is routed
        // before it reaches here (docs/self-hosting/reverse-proxy.md). Without the profile running it answers 500.
        { source: "/desk/:path*", destination: `${deskProxy}/desk/:path*` },
      ],
      afterFiles: [],
      fallback: [],
    };
  },
  async headers() {
    return [
      {
        // Not on previews (the preview server sets its own frame-ancestors and sandbox policy) or built pages' frames
        // under /pf/ (lib/server/pages.ts sends a sandboxing CSP with frame-ancestors 'self').
        source: "/((?!ask/code/preview/|pf/).*)",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "same-origin" },
          { key: "X-Frame-Options", value: "DENY" },
        ],
      },
      {
        // The service worker: always re-checked, so a fix reaches phones at once.
        source: "/sw.js",
        headers: [
          { key: "Cache-Control", value: "no-cache, no-store, must-revalidate" },
          { key: "Service-Worker-Allowed", value: "/" },
        ],
      },
    ];
  },
};

export default config;
