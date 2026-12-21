import { type MediaKind, SIZES, type SizeName, VIDEO_SIZES } from "./catalog";
import { call, type Endpoint, listModelIds, MediaProviderError, type Output, sniffMime } from "./http";

/**
 * Picture and clip makers on the office's own server.
 *
 * openai: any service speaking the OpenAI images API (a diffusers server counts):
 *   POST {base}/images/generations {model, prompt, n, size: "WxH", response_format: "b64_json"} -> {data:[{b64_json}]}
 *   POST {base}/images/edits (multipart: image, prompt, model, n, size)                            -> same
 *   Video on the same kind of service, Inferazo's contract (OpenAI has no open video API):
 *   POST {base}/videos/generations {model, prompt, size, seconds} -> {data:[{b64_json, mime_type?}]}
 *   GET  {base}/models lists what is installed.
 * comfyui: ComfyUI's own API. An API-format workflow per model (ours, or the admin's own) with placeholders
 *   "{{prompt}}", "{{width}}", "{{height}}", "{{seed}}", "{{image}}" (an uploaded picture name, for edits) is
 *   queued with POST /prompt, polled at GET /history/{prompt_id}, and each output file fetched from GET /view.
 *   ComfyUI (GPL-3.0) runs unmodified as its own service; we only call its HTTP API.
 */
export type ImageProviderKind = "openai" | "comfyui";

export interface GenerateRequest {
  kind: Exclude<MediaKind, "speech">;
  /** The provider's own model id (served id or workflow name). */
  model: string;
  prompt: string;
  size: SizeName;
  n: number;
  /** For edits: the picture to change. */
  image?: Output;
  seed?: number;
}

export interface ImageProvider {
  readonly kind: ImageProviderKind;
  /** Model ids the service has. */
  models(): Promise<string[]>;
  generate(r: GenerateRequest): Promise<Output[]>;
}

const dims = (r: GenerateRequest) => (r.kind === "video" ? VIDEO_SIZES : SIZES)[r.size];

export class OpenAIImages implements ImageProvider {
  readonly kind = "openai" as const;
  constructor(private readonly e: Endpoint) {}

  models() {
    return listModelIds(this.e);
  }

  async generate(r: GenerateRequest): Promise<Output[]> {
    const { width, height } = dims(r);
    const size = `${width}x${height}`;
    let res: Response;
    if (r.kind === "video") {
      res = await call(this.e, "/videos/generations", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: r.model, prompt: r.prompt, size, seconds: 5 }),
        timeoutMs: 2 * 3_600_000,
      });
    } else if (r.image) {
      const fd = new FormData();
      fd.append("image", new Blob([r.image.bytes as BlobPart], { type: r.image.mime }), "image");
      fd.append("prompt", r.prompt);
      fd.append("model", r.model);
      fd.append("n", String(r.n));
      fd.append("size", size);
      fd.append("response_format", "b64_json");
      res = await call(this.e, "/images/edits", { method: "POST", body: fd, timeoutMs: 3_600_000 }).catch((x) => {
        if (x instanceof MediaProviderError && (x.status === 404 || x.status === 405)) {
          throw new MediaProviderError("This picture service does not do edits", x.status);
        }
        throw x;
      });
    } else {
      res = await call(this.e, "/images/generations", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: r.model, prompt: r.prompt, n: r.n, size, response_format: "b64_json" }),
        timeoutMs: 3_600_000,
      });
    }
    const j = (await res.json()) as { data?: { b64_json?: string; mime_type?: string }[] };
    const out = (j.data ?? [])
      .filter((d) => typeof d.b64_json === "string")
      .map((d) => {
        const bytes = new Uint8Array(Buffer.from(d.b64_json as string, "base64"));
        return { bytes, mime: d.mime_type ?? sniffMime(bytes, r.kind === "video" ? "video/mp4" : "image/png") };
      });
    if (out.length === 0) throw new MediaProviderError("The media service returned no pictures");
    return out;
  }
}

export type Workflow = Record<string, { class_type: string; inputs: Record<string, unknown> }>;

/** Replace placeholders in string inputs; a whole-string "{{width}}" becomes a number. */
export function fillWorkflow(wf: Workflow, v: Record<string, string | number>): Workflow {
  const fill = (x: unknown): unknown => {
    if (typeof x === "string") {
      const whole = /^\{\{(\w+)\}\}$/.exec(x);
      if (whole?.[1] && whole[1] in v) return v[whole[1]];
      return x.replace(/\{\{(\w+)\}\}/g, (m, k: string) => (k in v ? String(v[k]) : m));
    }
    if (Array.isArray(x)) return x.map(fill);
    if (x && typeof x === "object") return Object.fromEntries(Object.entries(x).map(([k, y]) => [k, fill(y)]));
    return x;
  };
  return fill(wf) as Workflow;
}

/**
 * Default API-format workflows, written for ComfyUI's stock nodes and the file names ComfyUI's own templates use.
 * An office whose ComfyUI names files differently pastes its own workflow per model in Settings.
 */
export const DEFAULT_WORKFLOWS: Record<string, Workflow> = {
  "flux2-klein-4b": {
    "1": { class_type: "UNETLoader", inputs: { unet_name: "flux-2-klein-4b.safetensors", weight_dtype: "default" } },
    "2": { class_type: "CLIPLoader", inputs: { clip_name: "qwen_3_4b.safetensors", type: "flux2" } },
    "3": { class_type: "VAELoader", inputs: { vae_name: "flux2-vae.safetensors" } },
    "4": { class_type: "CLIPTextEncode", inputs: { text: "{{prompt}}", clip: ["2", 0] } },
    "5": { class_type: "EmptyLatentImage", inputs: { width: "{{width}}", height: "{{height}}", batch_size: "{{n}}" } },
    "6": {
      class_type: "KSampler",
      inputs: {
        model: ["1", 0],
        positive: ["4", 0],
        negative: ["4", 0],
        latent_image: ["5", 0],
        seed: "{{seed}}",
        steps: 4,
        cfg: 1,
        sampler_name: "euler",
        scheduler: "simple",
        denoise: 1,
      },
    },
    "7": { class_type: "VAEDecode", inputs: { samples: ["6", 0], vae: ["3", 0] } },
    "8": { class_type: "SaveImage", inputs: { images: ["7", 0], filename_prefix: "inferazo" } },
  },
  "z-image-turbo": {
    "1": { class_type: "UNETLoader", inputs: { unet_name: "z_image_turbo_bf16.safetensors", weight_dtype: "default" } },
    "2": { class_type: "CLIPLoader", inputs: { clip_name: "qwen_3_4b.safetensors", type: "lumina2" } },
    "3": { class_type: "VAELoader", inputs: { vae_name: "ae.safetensors" } },
    "4": { class_type: "CLIPTextEncode", inputs: { text: "{{prompt}}", clip: ["2", 0] } },
    "5": {
      class_type: "EmptySD3LatentImage",
      inputs: { width: "{{width}}", height: "{{height}}", batch_size: "{{n}}" },
    },
    "6": {
      class_type: "KSampler",
      inputs: {
        model: ["1", 0],
        positive: ["4", 0],
        negative: ["4", 0],
        latent_image: ["5", 0],
        seed: "{{seed}}",
        steps: 8,
        cfg: 1,
        sampler_name: "res_multistep",
        scheduler: "simple",
        denoise: 1,
      },
    },
    "7": { class_type: "VAEDecode", inputs: { samples: ["6", 0], vae: ["3", 0] } },
    "8": { class_type: "SaveImage", inputs: { images: ["7", 0], filename_prefix: "inferazo" } },
  },
  "wan2.2-ti2v-5b": {
    "1": {
      class_type: "UNETLoader",
      inputs: { unet_name: "wan2.2_ti2v_5B_fp16.safetensors", weight_dtype: "default" },
    },
    "2": { class_type: "CLIPLoader", inputs: { clip_name: "umt5_xxl_fp8_e4m3fn_scaled.safetensors", type: "wan" } },
    "3": { class_type: "VAELoader", inputs: { vae_name: "wan2.2_vae.safetensors" } },
    "4": { class_type: "CLIPTextEncode", inputs: { text: "{{prompt}}", clip: ["2", 0] } },
    "9": { class_type: "CLIPTextEncode", inputs: { text: "", clip: ["2", 0] } },
    "5": {
      class_type: "Wan22ImageToVideoLatent",
      inputs: { vae: ["3", 0], width: "{{width}}", height: "{{height}}", length: 121, batch_size: 1 },
    },
    "6": {
      class_type: "KSampler",
      inputs: {
        model: ["1", 0],
        positive: ["4", 0],
        negative: ["9", 0],
        latent_image: ["5", 0],
        seed: "{{seed}}",
        steps: 20,
        cfg: 5,
        sampler_name: "uni_pc",
        scheduler: "simple",
        denoise: 1,
      },
    },
    "7": { class_type: "VAEDecode", inputs: { samples: ["6", 0], vae: ["3", 0] } },
    "8": { class_type: "CreateVideo", inputs: { images: ["7", 0], fps: 24 } },
    "10": {
      class_type: "SaveVideo",
      inputs: { video: ["8", 0], filename_prefix: "inferazo", format: "mp4", codec: "h264" },
    },
  },
};

interface HistoryFile {
  filename: string;
  subfolder?: string;
  type?: string;
}

export class ComfyUI implements ImageProvider {
  readonly kind = "comfyui" as const;
  constructor(
    private readonly e: Endpoint,
    /** Workflow per model id; the admin's own override defaults. */
    private readonly workflows: Record<string, Workflow> = DEFAULT_WORKFLOWS,
    private readonly pollMs = 2000,
  ) {}

  async models(): Promise<string[]> {
    await call(this.e, "/system_stats", { timeoutMs: 10_000 });
    return Object.keys(this.workflows);
  }

  private async upload(img: Output): Promise<string> {
    const fd = new FormData();
    fd.append("image", new Blob([img.bytes as BlobPart], { type: img.mime }), `inferazo-${Date.now()}.png`);
    fd.append("overwrite", "true");
    const r = (await (await call(this.e, "/upload/image", { method: "POST", body: fd })).json()) as { name: string };
    return r.name;
  }

  async generate(r: GenerateRequest): Promise<Output[]> {
    const wf = this.workflows[r.model];
    if (!wf) throw new MediaProviderError(`No ComfyUI workflow for ${r.model}`);
    const { width, height } = dims(r);
    const vals: Record<string, string | number> = {
      prompt: r.prompt,
      width,
      height,
      n: r.n,
      seed: r.seed ?? Math.floor(Math.random() * 2 ** 31),
    };
    if (r.image) vals.image = await this.upload(r.image);
    const q = (await (
      await call(this.e, "/prompt", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: fillWorkflow(wf, vals), client_id: "inferazo" }),
      })
    ).json()) as { prompt_id?: string; error?: unknown };
    if (!q.prompt_id) throw new MediaProviderError("ComfyUI did not queue the workflow");
    const deadline = Date.now() + (r.kind === "video" ? 2 * 3_600_000 : 3_600_000);
    while (Date.now() < deadline) {
      const h = (await (await call(this.e, `/history/${encodeURIComponent(q.prompt_id)}`)).json()) as Record<
        string,
        { status?: { status_str?: string }; outputs?: Record<string, Record<string, HistoryFile[]>> }
      >;
      const job = h[q.prompt_id];
      if (job?.status?.status_str === "error")
        throw new MediaProviderError("ComfyUI reported an error running the workflow");
      if (job?.outputs && Object.keys(job.outputs).length) {
        const filesOut: HistoryFile[] = [];
        for (const node of Object.values(job.outputs))
          for (const k of ["images", "gifs", "videos"])
            for (const f of node[k] ?? []) if (f.type !== "temp") filesOut.push(f);
        const out: Output[] = [];
        for (const f of filesOut) {
          const qs = new URLSearchParams({
            filename: f.filename,
            subfolder: f.subfolder ?? "",
            type: f.type ?? "output",
          });
          const bytes = new Uint8Array(await (await call(this.e, `/view?${qs}`)).arrayBuffer());
          out.push({ bytes, mime: sniffMime(bytes, r.kind === "video" ? "video/mp4" : "image/png") });
        }
        if (!out.length) throw new MediaProviderError("ComfyUI finished with no output files");
        return out;
      }
      await new Promise((ok) => setTimeout(ok, this.pollMs));
    }
    throw new MediaProviderError("ComfyUI took too long");
  }
}

export function createImageProvider(
  kind: ImageProviderKind,
  e: Endpoint,
  workflows?: Record<string, Workflow>,
  pollMs?: number,
): ImageProvider {
  return kind === "comfyui" ? new ComfyUI(e, workflows ?? DEFAULT_WORKFLOWS, pollMs) : new OpenAIImages(e);
}
