export const dynamic = "force-dynamic";

/**
 * Liveness, and what the desktop app's "Check connection" reads (apps/desktop/src-tauri/src/server_api.rs): that
 * this is an Inferazo server, its version and mode. Nothing private: no sign-in needed.
 */
export function GET() {
  const mode = process.env.INFERAZO_MODE === "onprem" ? "onprem" : "saas";
  return Response.json({ ok: true, service: "inferazo", version: process.env.INFERAZO_VERSION ?? "dev", mode });
}
