/**
 * Whether Create runs on this server, from the environment alone (the web app and the bot worker decide the same
 * way). CREATE=0 turns it off; a render mode or image must be set; Inferazo Cloud needs CREATE_IN_SAAS=1.
 */
export function createRenderMode(env: Record<string, string | undefined>): "docker" | "local" | "fake" | null {
  const m = env.CREATE_RENDER ?? (env.CREATE_RENDER_IMAGE ? "docker" : "");
  return m === "docker" || m === "local" || m === "fake" ? m : null;
}

export function createEnabled(mode: "saas" | "onprem", env: Record<string, string | undefined>): boolean {
  if (env.CREATE === "0" || !createRenderMode(env)) return false;
  return mode === "saas" ? env.CREATE_IN_SAAS === "1" : true;
}

/** Drafts and changes a day per workspace on Inferazo Cloud (0 = no limit). */
export function createPerDay(mode: "saas" | "onprem", env: Record<string, string | undefined>): number {
  return mode === "saas" ? Math.max(0, Number(env.TRIAL_CREATE_PER_DAY ?? 10)) : 0;
}
