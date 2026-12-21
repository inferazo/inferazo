import { call, type FetchLike, MediaProviderError, sniffMime } from "./http";
import { assertTrialMedia, type OrResult, type TrialModel } from "./openrouter";

/**
 * Hosted-trial pictures and clips through kie.ai (saas only; owner decision 17 Dec 2026: "use open source as much as
 * possible ... even if it's not private we can use them because it's a trial"). On an install media is made only by
 * the office's own open models, and `assertTrialMedia` refuses this path outside saas.
 *
 * API (one shape for every kie "market" model), checked 17 Dec 2026 against Cliptude's working client
 * (videos/pipeline/z_image_client.py) and the model pages https://kie.ai/z-image and https://kie.ai/ltx-2-5
 * (docs.kie.ai/market/z-image/z-image and docs.kie.ai/market/ltx/2-5-fast-text-to-video render client-side only):
 * - POST {base}/api/v1/jobs/createTask, Authorization: Bearer <KIE_API_KEY>, {model, input: {...}}
 *   -> {code: 200, data: {taskId}}
 * - GET {base}/api/v1/jobs/recordInfo?taskId=... -> {code, data: {state: waiting|queuing|generating|success|fail,
 *   resultJson: "{\"resultUrls\": [...]}", failCode, failMsg, creditsConsumed}}
 * - The result URL is a plain signed file URL (no key); kie keeps it about 14 days, so it is downloaded at once into
 *   the tenant's storage and the browser is only ever given our own URL.
 *
 * Data handling, read 17 Dec 2026: https://kie.ai/logs ("Media files (images, videos, audio, etc.) are retained for
 * 14 days, and log data is retained for 2 months"); https://kie.ai/terms-of-use section 3 (a licence to use, host and
 * store what you send "solely for the purpose of operating and improving our services"); https://kie.ai/privacy-policy
 * says nothing about prompts or training. Not zero-data-retention: the trial label says so (lib/privacy.ts).
 *
 * Prices (https://kie.ai/pricing, https://kie.ai/z-image, https://kie.ai/ltx-2-5, 17 Dec 2026; 1 credit ~ $0.005):
 * - z-image: 0.8 credits a picture (~$0.004).
 * - ltx/2-5-fast-text-to-video: 10.8 credits (~$0.054) a second at 720p; 6-20 s in 2 s steps, so the shortest clip
 *   (6 s) is ~$0.32.
 */

export const KIE_CREDIT_USD = 0.005;

export interface KieEndpoint {
  /** e.g. https://api.kie.ai */
  baseUrl: string;
  apiKey: string;
  mode: string;
  fetch?: FetchLike;
  /** Polling interval (ms). */
  pollMs?: number;
  /** Stop waiting after this long (ms). */
  maxWaitMs?: number;
}

/** z-image takes these ratios; the trial offers 16:9, 1:1 and 9:16. */
const IMAGE_ASPECT: Record<string, string> = { "16:9": "16:9", "1:1": "1:1", "9:16": "9:16" };
/** LTX 2.5 takes 16:9, 9:16, 1:1, 3:2, 2:3. */
const VIDEO_ASPECT: Record<string, string> = { "16:9": "16:9", "1:1": "1:1", "9:16": "9:16" };

/** LTX 2.5 fast clip lengths kie accepts: 6 to 20 s in 2 s steps. */
export function ltxSeconds(s: number): number {
  const even = Math.round(s / 2) * 2;
  return Math.min(Math.max(even, 6), 20);
}

async function createTask(e: KieEndpoint, model: string, input: Record<string, unknown>): Promise<string> {
  const r = await call({ baseUrl: e.baseUrl, apiKey: e.apiKey, fetch: e.fetch }, "/api/v1/jobs/createTask", {
    method: "POST",
    headers: { "content-type": "application/json" },
    timeoutMs: 30_000,
    body: JSON.stringify({ model, input }),
  });
  const j = (await r.json()) as { code?: number; msg?: string; data?: { taskId?: string } };
  if (j.code !== 200 || !j.data?.taskId) {
    throw new MediaProviderError(
      `kie.ai did not start the job: ${String(j.msg ?? j.code ?? "no task id").slice(0, 200)}`,
    );
  }
  return j.data.taskId;
}

interface KieDone {
  url: string;
  credits: number | null;
}

async function waitFor(e: KieEndpoint, taskId: string): Promise<KieDone> {
  const ep = { baseUrl: e.baseUrl, apiKey: e.apiKey, fetch: e.fetch };
  const end = Date.now() + (e.maxWaitMs ?? 15 * 60_000);
  for (;;) {
    const j = (await (
      await call(ep, `/api/v1/jobs/recordInfo?taskId=${encodeURIComponent(taskId)}`, { timeoutMs: 30_000 })
    ).json()) as {
      data?: { state?: string; resultJson?: unknown; failMsg?: string; failCode?: string; creditsConsumed?: number };
    };
    const d = j.data ?? {};
    if (d.state === "success") {
      const url = firstUrl(d.resultJson);
      if (!url) throw new MediaProviderError("kie.ai finished but gave no file");
      const credits = Number(d.creditsConsumed);
      return { url, credits: Number.isFinite(credits) && credits > 0 ? credits : null };
    }
    if (d.state === "fail") {
      throw new MediaProviderError(
        `kie.ai could not make it: ${String(d.failMsg ?? d.failCode ?? "failed").slice(0, 200)}`,
      );
    }
    if (Date.now() > end) throw new MediaProviderError("kie.ai took too long");
    await new Promise((res) => setTimeout(res, e.pollMs ?? 5_000));
  }
}

/** resultJson is a JSON string (sometimes an object) with resultUrls (or urls / originUrls). */
export function firstUrl(resultJson: unknown): string | null {
  let o: unknown = resultJson;
  if (typeof o === "string") {
    try {
      o = JSON.parse(o);
    } catch {
      return null;
    }
  }
  if (!o || typeof o !== "object") return null;
  const r = o as Record<string, unknown>;
  const list = [r.resultUrls, r.urls, r.originUrls].find((x) => Array.isArray(x) && x.length) as unknown[] | undefined;
  const u = list?.[0];
  return typeof u === "string" && /^https?:\/\//.test(u.trim()) ? u.trim() : null;
}

/** The result file is a signed URL on kie's storage: fetched without our key. */
async function download(e: KieEndpoint, url: string): Promise<Uint8Array> {
  const f = e.fetch ?? fetch;
  const res = await f(url, { signal: AbortSignal.timeout(180_000) }).catch((x) => {
    throw new MediaProviderError(`Could not download the result: ${(x as Error).message}`);
  });
  if (!res.ok) throw new MediaProviderError(`Could not download the result: ${res.status}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (!bytes.length) throw new MediaProviderError("The result file was empty");
  return bytes;
}

function cost(done: KieDone): number | null {
  return done.credits === null ? null : Number((done.credits * KIE_CREDIT_USD).toFixed(6));
}

export async function kieImage(e: KieEndpoint, m: TrialModel, prompt: string, size: string): Promise<OrResult> {
  assertTrialMedia(e.mode, m);
  const taskId = await createTask(e, m.id, {
    prompt: prompt.slice(0, 1000),
    aspect_ratio: IMAGE_ASPECT[size] ?? "1:1",
    nsfw_checker: true,
  });
  const done = await waitFor(e, taskId);
  const bytes = await download(e, done.url);
  return { bytes, mime: sniffMime(bytes, "image/png"), costUsd: cost(done), generationId: taskId };
}

export interface KieVideoOpts {
  seconds: number;
  resolution: string;
  size: string;
}

export async function kieVideo(e: KieEndpoint, m: TrialModel, prompt: string, o: KieVideoOpts): Promise<OrResult> {
  assertTrialMedia(e.mode, m);
  const taskId = await createTask(e, m.id, {
    prompt: prompt.slice(0, 5000),
    duration: ltxSeconds(o.seconds),
    resolution: o.resolution === "1080p" ? "1080p" : "720p",
    fps: 24,
    aspect_ratio: VIDEO_ASPECT[o.size] ?? "16:9",
  });
  const done = await waitFor(e, taskId);
  const bytes = await download(e, done.url);
  return { bytes, mime: sniffMime(bytes, "video/mp4"), costUsd: cost(done), generationId: taskId };
}
