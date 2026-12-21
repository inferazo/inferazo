import http from "node:http";

/**
 * A stand-in for the office's media services: an OpenAI-compatible images/video/speech server under /v1 and a
 * ComfyUI under /comfy. Returns tiny valid PNG / MP4-ish / MP3-ish bytes; records every request (without file
 * bodies) at /__requests. No model is downloaded or run.
 */
export const PNG_1PX = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
export const MP4_STUB = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypisom"), Buffer.alloc(16)]);
export const MP3_STUB = Buffer.concat([Buffer.from("ID3"), Buffer.alloc(29)]);
export const WAV_STUB = Buffer.concat([
  Buffer.from("RIFF"),
  Buffer.alloc(4),
  Buffer.from("WAVEfmt "),
  Buffer.alloc(20),
]);

export interface FakeMedia {
  url: string;
  close(): Promise<void>;
}

export async function startFakeMedia(): Promise<FakeMedia> {
  const requests: { method: string; path: string; auth: boolean; body?: unknown }[] = [];
  const voices = ["af_heart", "am_michael"];
  const jobs = new Map<string, number>();
  const kieJobs = new Map<string, { model: string; fail: boolean }>();
  let n = 0;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks);
      const url = new URL(req.url ?? "/", "http://x");
      const p = url.pathname;
      const send = (code: number, body: unknown, type = "application/json") => {
        res.writeHead(code, { "content-type": type });
        res.end(Buffer.isBuffer(body) ? body : JSON.stringify(body));
      };
      if (p === "/__requests") return send(200, requests);
      if (p === "/__reset") {
        requests.length = 0;
        return send(200, {});
      }
      const isJson = String(req.headers["content-type"] ?? "").includes("json");
      let body: unknown;
      try {
        body = isJson && raw.length ? JSON.parse(raw.toString()) : undefined;
      } catch {}
      requests.push({ method: req.method ?? "GET", path: p, auth: !!req.headers.authorization, body });
      const b = (body ?? {}) as Record<string, unknown>;
      if (p === "/v1/models")
        return send(200, {
          data: [
            { id: "flux-2-klein-4b" },
            { id: "z-image-turbo" },
            { id: "qwen-image-2.1" },
            { id: "wan2.2-ti2v-5b" },
            { id: "kokoro" },
          ],
        });
      if (p === "/v1/images/generations") {
        if (String(b.prompt ?? "").includes("FAIL")) return send(500, { error: "boom" });
        const count = Math.min(Number(b.n ?? 1), 4);
        return send(200, { data: Array.from({ length: count }, () => ({ b64_json: PNG_1PX.toString("base64") })) });
      }
      if (p === "/v1/images/edits") {
        if (!raw.includes(Buffer.from('name="image"'))) return send(400, { error: "no image" });
        return send(200, { data: [{ b64_json: PNG_1PX.toString("base64") }] });
      }
      if (p === "/v1/videos/generations") return send(200, { data: [{ b64_json: MP4_STUB.toString("base64") }] });
      if (p === "/v1/audio/voices" && req.method === "GET") return send(200, { voices });
      if (p === "/v1/audio/voices" && req.method === "POST") {
        const name = /name="name"\r\n\r\n([^\r]+)/.exec(raw.toString("latin1"))?.[1] ?? "clone";
        const id = `clone_${name.replace(/\W/g, "_").toLowerCase()}`;
        voices.push(id);
        return send(200, { voice: id });
      }
      if (p === "/v1/audio/speech") {
        if (!voices.includes(String(b.voice))) return send(400, { error: "unknown voice" });
        return send(200, b.response_format === "wav" ? WAV_STUB : MP3_STUB, "audio/mpeg");
      }
      // OpenRouter media (Inferazo Cloud): Images API, speech, async videos. "FAIL" in a prompt/text fails.
      if (p === "/api/v1/images" && req.method === "POST") {
        if (String(b.prompt ?? "").includes("FAIL")) return send(500, { error: "boom" });
        return send(200, {
          data: [{ b64_json: PNG_1PX.toString("base64"), media_type: "image/png" }],
          usage: { cost: 0.015 },
        });
      }
      if (p === "/api/v1/audio/speech" && req.method === "POST") {
        if (String(b.input ?? "").includes("FAIL")) return send(500, { error: "boom" });
        res.writeHead(200, { "content-type": "audio/mpeg", "x-generation-id": "gen-speech-1" });
        return res.end(MP3_STUB);
      }
      if (p === "/api/v1/videos" && req.method === "POST") {
        const id = `vid-${++n}`;
        jobs.set(id, 0);
        return send(202, { id, polling_url: `/api/v1/videos/${id}`, status: "pending" });
      }
      const vid = /^\/api\/v1\/videos\/([^/]+)(\/content)?$/.exec(p);
      if (vid?.[1]) {
        const id = vid[1];
        if (vid[2]) return send(200, MP4_STUB, "video/mp4");
        const polls = (jobs.get(id) ?? 0) + 1;
        jobs.set(id, polls);
        if (polls < 2) return send(200, { id, status: "in_progress" });
        const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        return send(200, {
          id,
          status: "completed",
          unsigned_urls: [`${base}/api/v1/videos/${id}/content?index=0`],
          usage: { cost: 0.28 },
        });
      }
      // kie.ai (Inferazo Cloud pictures and clips): createTask, then recordInfo (success on the 2nd poll), then the
      // result file at a plain URL. "FAIL" in a prompt makes the job fail; a missing key is a 401.
      if (p === "/api/v1/jobs/createTask" && req.method === "POST") {
        if (!req.headers.authorization) return send(401, { code: 401, msg: "no key" });
        const id = `kie-${++n}`;
        jobs.set(id, 0);
        kieJobs.set(id, { model: String(b.model), fail: JSON.stringify(b.input ?? {}).includes("FAIL") });
        return send(200, { code: 200, msg: "success", data: { taskId: id } });
      }
      if (p === "/api/v1/jobs/recordInfo") {
        const id = url.searchParams.get("taskId") ?? "";
        const job = kieJobs.get(id);
        if (!job) return send(200, { code: 404, msg: "no such task" });
        const polls = (jobs.get(id) ?? 0) + 1;
        jobs.set(id, polls);
        if (polls < 2) return send(200, { code: 200, data: { taskId: id, state: "generating" } });
        if (job.fail) return send(200, { code: 200, data: { taskId: id, state: "fail", failMsg: "content blocked" } });
        const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        const video = job.model.startsWith("ltx/");
        return send(200, {
          code: 200,
          data: {
            taskId: id,
            state: "success",
            creditsConsumed: video ? 64.8 : 0.8,
            resultJson: JSON.stringify({ resultUrls: [`${base}/kie-files/${id}.${video ? "mp4" : "png"}`] }),
          },
        });
      }
      const kf = /^\/kie-files\/(.+)\.(png|mp4)$/.exec(p);
      if (kf) {
        if (req.headers.authorization) return send(400, { error: "result URLs are fetched without a key" });
        return kf[2] === "mp4" ? send(200, MP4_STUB, "video/mp4") : send(200, PNG_1PX, "image/png");
      }
      // ComfyUI
      if (p === "/comfy/system_stats") return send(200, { system: { comfyui_version: "fake" } });
      if (p === "/comfy/upload/image") return send(200, { name: "uploaded.png" });
      if (p === "/comfy/prompt") {
        const id = `job-${++n}`;
        jobs.set(id, 0);
        return send(200, { prompt_id: id });
      }
      const hist = /^\/comfy\/history\/(.+)$/.exec(p);
      if (hist?.[1]) {
        const id = decodeURIComponent(hist[1]);
        const polls = (jobs.get(id) ?? 0) + 1;
        jobs.set(id, polls);
        if (polls < 2) return send(200, {});
        return send(200, {
          [id]: {
            status: { status_str: "success" },
            outputs: { "8": { images: [{ filename: `${id}.png`, subfolder: "", type: "output" }] } },
          },
        });
      }
      if (p === "/comfy/view") return send(200, PNG_1PX, "image/png");
      send(404, { error: "not found" });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise((r) => server.close(() => r())) };
}
