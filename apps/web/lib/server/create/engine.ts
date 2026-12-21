import { createReadStream, createWriteStream } from "node:fs";
import { chmod, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createFileKey, loadConfig, log } from "@inferazo/core";
import {
  assertSpec,
  type Brand,
  type CarouselSpec,
  type ClipsSpec,
  type Cue,
  cuesFromWords,
  extractJson,
  findTemplate,
  generatedImages,
  type InputInfo,
  inputRefs,
  JOB_FILE,
  mapImages,
  normalise,
  RESULT_FILE,
  type RenderJob,
  type RenderResult,
  repairPrompt,
  type Spec,
  SpecError,
  type SpecKind,
  spreadWords,
  systemPrompt,
  type Template,
  timedTranscript,
  userPrompt,
  type VideoSpec,
  type Word,
} from "@inferazo/create";
import {
  type Creation,
  type CreationFile,
  type CreationInput,
  type CreationVersion,
  createAssets,
  creations,
  creationVersions,
  documents,
  logActivity,
  mediaItems,
  voiceClips,
  withTenant,
} from "@inferazo/db";
import { pageSearchText, parseDocument } from "@inferazo/rag";
import { and, eq, sql } from "drizzle-orm";
import { db, files } from "../services";
import { type Actor, draftCall, makePicture, picturesAvailable, speak, speechSource, wordTimings } from "./ai";
import { brandFor, defaultConcurrency, executor, limitsFor, renderDir, renderTimeoutMs } from "./config";
import { templatesForTenant } from "./templates";

/**
 * The queue: versions wait as "queued" rows; this process claims them (claim_create_job keeps each workspace under
 * its "renders at once"), drafts the spec with the model, makes what the draft needs (narration, pictures, word
 * timings), hands the render container a folder with job.json and the inputs, stores what comes back, and records
 * the cost. Bots' requests come through the same rows (the worker inserts them).
 */

const g = globalThis as unknown as { __izCreateLoop?: { running: number; timer?: NodeJS.Timeout; kicks: number } };
const loop = () => (g.__izCreateLoop ??= { running: 0, kicks: 0 });
const MAX_IN_PROCESS = () => Math.max(1, Number(process.env.CREATE_PROCESS_MAX ?? 4));

/** Look for queued work now (after a new request) and every few seconds (bots' requests, restarts). */
export function kick(): void {
  const l = loop();
  l.kicks++;
  void drain().catch((e) => log.warn("create queue failed", { tenant_id: "system", error: (e as Error).message }));
}

export function startCreateLoop(): void {
  const l = loop();
  if (l.timer) return;
  l.timer = setInterval(kick, Number(process.env.CREATE_POLL_MS ?? 5000));
  l.timer.unref?.();
  kick();
}

async function drain(): Promise<void> {
  const l = loop();
  while (l.running < MAX_IN_PROCESS()) {
    const r = await db().execute(sql`SELECT * FROM claim_create_job(${defaultConcurrency()})`);
    const job = (r as unknown as { rows: { id: string; tenant_id: string; creation_id: string }[] }).rows[0];
    if (!job) return;
    l.running++;
    void process1(job.tenant_id, job.creation_id, job.id)
      .catch((e) => log.error("create job crashed", { tenant_id: job.tenant_id, error: (e as Error).message }))
      .finally(() => {
        l.running--;
        kick();
      });
  }
}

async function setVersion(tenantId: string, id: string, set: Partial<typeof creationVersions.$inferInsert>) {
  await withTenant(db(), tenantId, (tx) =>
    tx
      .update(creationVersions)
      .set(set)
      .where(and(eq(creationVersions.tenantId, tenantId), eq(creationVersions.id, id))),
  );
}

/** Plain-language errors for the person; internals go to the server log. */
function plain(e: unknown): string {
  const m = (e as Error)?.message ?? String(e);
  if (e instanceof SpecError) return "The draft didn't fit the template after two tries. Try rewording the request.";
  if (/spend cap|costs about|this trial has/i.test(m)) return m;
  if (/daily|a day per workspace/i.test(m)) return m;
  if (/timed out|deadline/i.test(m))
    return "Rendering took longer than the 10-minute limit. Try fewer slides or a shorter video.";
  return m.length < 200 && !/[{}<>]|at \w+ \(/.test(m) ? m : "Something went wrong while making it. Try again.";
}

async function process1(tenantId: string, creationId: string, versionId: string): Promise<void> {
  const t0 = Date.now();
  const { c, v, prev } = await withTenant(db(), tenantId, async (tx) => {
    const [c] = await tx
      .select()
      .from(creations)
      .where(and(eq(creations.tenantId, tenantId), eq(creations.id, creationId)));
    const [v] = await tx
      .select()
      .from(creationVersions)
      .where(and(eq(creationVersions.tenantId, tenantId), eq(creationVersions.id, versionId)));
    const prev = c
      ? (
          await tx
            .select()
            .from(creationVersions)
            .where(
              and(
                eq(creationVersions.tenantId, tenantId),
                eq(creationVersions.creationId, creationId),
                eq(creationVersions.n, c.currentVersion),
              ),
            )
        )[0]
      : undefined;
    return { c, v, prev };
  });
  if (!c || !v) return;
  const actor: Actor = { tenantId, userId: v.createdBy, email: c.botId ? `bot:${c.botId}` : v.createdBy };
  let cost = 0;
  let model: string | null = null;
  try {
    const template = (await templatesForTenant(tenantId)).find((t) => t.id === c.template) ?? findTemplate(c.template);
    if (!template) throw new Error("That template is no longer available.");
    const brand = await withTenant(db(), tenantId, (tx) => brandFor(tx, tenantId));
    const limits = await withTenant(db(), tenantId, (tx) => limitsFor(tx, tenantId));

    // 1. The spec: drafted (or changed) by the model, or set directly for captions.
    let spec: Spec;
    const base = prev?.spec && prev.status === "ready" ? (prev.spec as unknown as Spec) : null;
    const recording = await recordingWords(actor, c, tenantId, versionId);
    if (template.kind === "captions" && (!base || v.n === 1)) {
      spec = assertSpec(
        normalise(
          "captions",
          { title: c.title, ...c.options },
          { source: c.inputs.find((i) => i.kind === "video")?.id ?? "in1" },
        ),
      );
    } else {
      await setVersion(tenantId, versionId, { stage: base ? "Making the change" : "Writing the draft" });
      const speech = template.kind === "video" && limits.narration ? await speechSource(actor) : null;
      const canPictures =
        limits.pictures && picturesAvailable() && (template.kind === "carousel" || template.kind === "video");
      const out = await draft(actor, template, c, v, base, {
        canPictures,
        narration: !!speech,
        transcript: recording ? timedTranscript(recording.segments) : undefined,
      });
      spec = out.spec;
      cost += out.costUsd;
      model = out.model;
    }

    // 2. Pictures the draft asked for (at most 3), or none when pictures are off.
    const job: RenderJob = { version: 1, spec, brand: { colors: brand.colors, font: brand.font }, inputs: {} };
    const dir = path.join(renderDir(), tenantId, versionId);
    const inDir = path.join(dir, "in");
    await rm(dir, { recursive: true, force: true });
    await mkdir(path.join(inDir, "files"), { recursive: true });
    await mkdir(path.join(dir, "out"), { recursive: true });
    const gen = generatedImages(spec).slice(0, 3);
    const made = new Map<string, string>();
    const extraInputs: CreationInput[] = [];
    if (gen.length && limits.pictures && picturesAvailable()) {
      await setVersion(tenantId, versionId, { stage: `Making ${gen.length} picture${gen.length === 1 ? "" : "s"}` });
      const size =
        spec.kind === "video" && spec.size === "1080x1920"
          ? "9:16"
          : spec.kind === "video" && spec.size === "1920x1080"
            ? "16:9"
            : "1:1";
      let n = 100 + c.inputs.length;
      for (const ref of gen) {
        try {
          const pic = await makePicture(actor, ref.slice(4), size);
          cost += pic.costUsd;
          const id = `in${n++}`;
          made.set(ref, id);
          extraInputs.push({ id, source: "generated", ref: pic.mediaId, kind: "image", name: ref.slice(4, 80) });
          const file = `files/${id}.${pic.mime.includes("png") ? "png" : "jpg"}`;
          await writeFile(path.join(inDir, file), pic.bytes);
          job.inputs[id] = { file, kind: "image", mime: pic.mime };
        } catch (e) {
          log.warn("create picture failed", { tenant_id: tenantId, error: (e as Error).message });
        }
      }
    }
    spec = mapImages(spec, (r) => (r.startsWith("gen:") ? made.get(r) : r));
    job.spec = spec;

    // 3. The inputs it refers to, and the logo.
    await setVersion(tenantId, versionId, { stage: "Gathering the files", spec: spec as never });
    for (const id of inputRefs(spec)) {
      if (job.inputs[id]) continue;
      const inp = c.inputs.find((i) => i.id === id);
      if (!inp || inp.kind === "text") continue;
      job.inputs[id] = await copyInput(tenantId, inp, inDir);
    }
    if (brand.logoAssetId) {
      try {
        job.inputs.in999 = await copyInput(
          tenantId,
          { id: "in999", source: "asset", ref: brand.logoAssetId, kind: "image", name: "logo" },
          inDir,
        );
        job.brand = { ...job.brand, logo: "in999" } as Brand;
      } catch {}
    }

    // 4. Narration and word timings (videos), caption cues (clips, captions).
    if (spec.kind === "video" && spec.narration) {
      await setVersion(tenantId, versionId, { stage: "Recording the narration" });
      const voice = String(c.options.voice ?? "");
      job.narration = {};
      job.sceneWords = {};
      for (const [i, s] of spec.scenes.entries()) {
        if (!s.say) continue;
        const out = await speak(actor, s.say, voice);
        cost += out.costUsd;
        const ext = out.mime.includes("wav")
          ? "wav"
          : out.mime.includes("mpeg") || out.mime.includes("mp3")
            ? "mp3"
            : "audio";
        const file = `files/narration-${i}.${ext}`;
        await writeFile(path.join(inDir, file), out.bytes);
        let words: Word[] = [];
        let seconds = 0;
        if (spec.captions) {
          try {
            const t = await wordTimings(actor, out.bytes, `n${i}.${ext}`, out.mime);
            words = t.words;
            seconds = t.seconds ?? 0;
          } catch (e) {
            log.warn("narration timings failed", { tenant_id: tenantId, error: (e as Error).message });
          }
        }
        if (!seconds) seconds = wavSeconds(out.bytes) ?? estimateSeconds(s.say);
        if (!words.length) words = spreadWords(s.say, 0, seconds);
        job.narration[String(i)] = { file, seconds };
        job.sceneWords[String(i)] = words;
      }
    }
    if ((spec.kind === "clips" && spec.captions) || spec.kind === "captions") {
      job.cues = recording ? cuesFromWords(recording.words) : [];
    }
    await writeFile(path.join(inDir, JOB_FILE), JSON.stringify(job));
    await openForSandbox(dir);

    // 5. Render.
    await withTenant(db(), tenantId, (tx) =>
      tx
        .update(creationVersions)
        .set({ status: "rendering", stage: renderStage(spec) })
        .where(and(eq(creationVersions.tenantId, tenantId), eq(creationVersions.id, versionId))),
    );
    const outcome = await executor().run({ tenantId, jobId: versionId, dir }, { timeoutMs: renderTimeoutMs() });
    const result = await readFile(path.join(dir, "out", RESULT_FILE), "utf8")
      .then((t) => JSON.parse(t) as RenderResult)
      .catch(() => null);
    if (outcome.timedOut) throw new Error("timed out");
    if (!result?.ok) {
      log.warn("render failed", {
        tenant_id: tenantId,
        exit: outcome.exitCode,
        error: result?.error,
        log: outcome.log.slice(-800),
      });
      throw new Error("The render didn't finish. Try again, or simplify the request.");
    }

    // 6. Store the files and finish.
    const stored: CreationFile[] = [];
    for (const f of result.files) {
      const key = createFileKey(tenantId, creationId, v.n, f.name);
      await putFile(tenantId, key, path.join(dir, "out", f.name));
      stored.push({ ...f, key });
    }
    const took = (Date.now() - t0) / 1000;
    await withTenant(db(), tenantId, async (tx) => {
      await tx
        .update(creationVersions)
        .set({
          status: "ready",
          stage: null,
          spec: spec as never,
          files: stored,
          model,
          costUsd: cost.toFixed(6),
          tookS: took,
          finishedAt: new Date(),
        })
        .where(and(eq(creationVersions.tenantId, tenantId), eq(creationVersions.id, versionId)));
      await tx
        .update(creations)
        .set({
          currentVersion: v.n,
          title: spec.title,
          updatedAt: new Date(),
          ...(extraInputs.length ? { inputs: [...c.inputs, ...extraInputs] } : {}),
        })
        .where(and(eq(creations.tenantId, tenantId), eq(creations.id, creationId)));
      await logActivity(tx, {
        tenantId,
        actorId: actor.userId,
        actorEmail: actor.email,
        action: "create.ready",
        targetType: "creation",
        targetId: creationId,
        detail: {
          kind: spec.kind,
          template: c.template,
          version: v.n,
          files: stored.length,
          seconds: Math.round(took),
          costUsd: cost,
        },
        model: model ?? undefined,
        costUsd: cost,
      });
    });
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  } catch (e) {
    log.warn("create failed", { tenant_id: tenantId, error: (e as Error).message });
    await withTenant(db(), tenantId, async (tx) => {
      await tx
        .update(creationVersions)
        .set({
          status: "failed",
          stage: null,
          error: plain(e),
          costUsd: cost.toFixed(6),
          model,
          finishedAt: new Date(),
        })
        .where(and(eq(creationVersions.tenantId, tenantId), eq(creationVersions.id, versionId)));
      await logActivity(tx, {
        tenantId,
        actorId: actor.userId,
        actorEmail: actor.email,
        action: "create.failed",
        targetType: "creation",
        targetId: creationId,
        detail: { template: c.template, version: v.n, costUsd: cost },
        costUsd: cost,
      });
    }).catch(() => {});
    await rm(path.join(renderDir(), tenantId, versionId), { recursive: true, force: true }).catch(() => {});
  }
}

function renderStage(spec: Spec): string {
  if (spec.kind === "carousel") return `Rendering ${spec.slides.length} slides`;
  if (spec.kind === "video") return "Rendering the video";
  if (spec.kind === "clips") return `Cutting ${spec.clips.length} clip${spec.clips.length === 1 ? "" : "s"}`;
  return "Adding the captions";
}

/** The model writes the spec; one more try with the problems listed when it doesn't fit. */
async function draft(
  a: Actor,
  template: Template,
  c: Creation,
  v: CreationVersion,
  base: Spec | null,
  o: { canPictures: boolean; narration: boolean; transcript?: string },
): Promise<{ spec: Spec; costUsd: number; model: string }> {
  const inputs: InputInfo[] = c.inputs
    .filter((i) => i.kind !== "text")
    .map((i) => ({ id: i.id, kind: i.kind as InputInfo["kind"], name: i.name }));
  const documentsText = await documentTexts(
    a.tenantId,
    c.inputs.filter((i) => i.kind === "text"),
  );
  const opts = c.options as Record<string, unknown>;
  const size = String(opts.size ?? template.defaults.size);
  const system = systemPrompt(template, { canGenerateImages: o.canPictures, narrationAvailable: o.narration });
  const user = userPrompt({
    request: v.ask,
    template,
    size,
    style: typeof opts.style === "string" ? opts.style : template.defaults.style,
    inputs,
    documents: documentsText,
    transcript: o.transcript,
    current: base ?? undefined,
  });
  const defaults: Record<string, unknown> = {
    ...template.defaults,
    ...opts,
    size,
    narration: o.narration && opts.narration !== false && template.defaults.narration !== false,
    source: c.inputs.find((i) => i.kind === "video")?.id ?? "in1",
  };
  let cost = 0;
  let model = "";
  let problems: string[] = [];
  let last = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    const prompt =
      attempt === 0 ? user : `${user}\n\nYour previous answer:\n${last.slice(0, 6000)}\n\n${repairPrompt(problems)}`;
    const r = await draftCall(a, system, prompt, template.kind === "video" ? 4000 : 3000);
    cost += r.costUsd;
    model = r.model;
    last = r.text;
    try {
      const raw = extractJson(r.text);
      const spec = normalise(template.kind as SpecKind, raw, defaults) as Spec;
      // Options the person chose on the card win over the model's.
      fixOptions(spec, opts, o);
      return { spec: assertSpec(spec), costUsd: cost, model };
    } catch (e) {
      problems = e instanceof SpecError ? e.problems : [(e as Error).message];
    }
  }
  throw new SpecError(problems);
}

function fixOptions(spec: Spec, opts: Record<string, unknown>, o: { narration: boolean }) {
  if (spec.kind === "carousel") {
    if (typeof opts.size === "string") (spec as CarouselSpec).size = opts.size as CarouselSpec["size"];
    if (typeof opts.platform === "string") (spec as CarouselSpec).platform = opts.platform as CarouselSpec["platform"];
  }
  if (spec.kind === "video") {
    const s = spec as VideoSpec;
    if (typeof opts.size === "string") s.size = opts.size as VideoSpec["size"];
    if (typeof opts.captions === "boolean") s.captions = opts.captions;
    if (!o.narration || opts.narration === false) {
      s.narration = false;
      for (const sc of s.scenes) delete sc.say;
    }
    if (typeof opts.sound === "string" && /^in\d+$/.test(opts.sound)) s.sound = opts.sound;
  }
  if (spec.kind === "clips") {
    const s = spec as ClipsSpec;
    if (typeof opts.size === "string") s.size = opts.size as ClipsSpec["size"];
    if (typeof opts.captions === "boolean") s.captions = opts.captions;
  }
}

const DOC_BUDGET = 16_000;

async function documentTexts(tenantId: string, docs: CreationInput[]): Promise<{ name: string; text: string }[]> {
  const out: { name: string; text: string }[] = [];
  let left = DOC_BUDGET;
  for (const d of docs) {
    if (left <= 500) break;
    const [row] = await withTenant(db(), tenantId, (tx) =>
      tx
        .select()
        .from(documents)
        .where(and(eq(documents.tenantId, tenantId), eq(documents.id, d.ref))),
    );
    if (!row) continue;
    try {
      const bytes = new Uint8Array(await files().get(tenantId, row.storageKey));
      const parsed = await parseDocument(loadConfig().parserUrl, row.filename, bytes);
      const text = parsed.pages
        .map((p) => pageSearchText(p))
        .join("\n\n")
        .slice(0, left);
      left -= text.length;
      out.push({ name: row.filename, text });
    } catch (e) {
      log.warn("create document read failed", { tenant_id: tenantId, error: (e as Error).message });
    }
  }
  return out;
}

/** Clips and captions need the recording's words: transcribed once and kept on the upload. */
async function recordingWords(a: Actor, c: Creation, tenantId: string, versionId: string) {
  if (c.kind !== "clips" && c.kind !== "captions") return null;
  const src = c.inputs.find((i) => i.kind === "video");
  if (!src || src.source !== "asset") throw new Error("Attach the recording (a video file) first.");
  const [asset] = await withTenant(db(), tenantId, (tx) =>
    tx
      .select()
      .from(createAssets)
      .where(and(eq(createAssets.tenantId, tenantId), eq(createAssets.id, src.ref))),
  );
  if (!asset) throw new Error("The recording was deleted.");
  const meta = asset.meta as {
    words?: Word[];
    segments?: { start: number; end: number; text: string }[];
    seconds?: number;
  };
  if (Array.isArray(meta.words) && Array.isArray(meta.segments)) return { words: meta.words, segments: meta.segments };
  await setVersion(tenantId, versionId, { stage: "Listening to the recording" });
  const blob = await files().blob(tenantId, asset.storageKey, asset.mime);
  const t = await wordTimings(a, blob, asset.name, asset.mime, { extract: true });
  await withTenant(db(), tenantId, (tx) =>
    tx
      .update(createAssets)
      .set({ meta: { ...meta, words: t.words, segments: t.segments, seconds: t.seconds } })
      .where(and(eq(createAssets.tenantId, tenantId), eq(createAssets.id, asset.id))),
  );
  return { words: t.words, segments: t.segments };
}

const EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "video/mp4": "mp4",
  "video/quicktime": "mov",
  "video/webm": "webm",
  "audio/mpeg": "mp3",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/mp4": "m4a",
  "audio/ogg": "ogg",
  "audio/flac": "flac",
};

/** Copy one input from tenant storage into the job's in folder (streamed: recordings can be hundreds of MB). */
async function copyInput(tenantId: string, i: CreationInput, inDir: string) {
  let key: string | null = null;
  let mime = "application/octet-stream";
  await withTenant(db(), tenantId, async (tx) => {
    if (i.source === "asset") {
      const [r] = await tx
        .select()
        .from(createAssets)
        .where(and(eq(createAssets.tenantId, tenantId), eq(createAssets.id, i.ref)));
      key = r?.storageKey ?? null;
      mime = r?.mime ?? mime;
    } else if (i.source === "media" || i.source === "generated") {
      const [r] = await tx
        .select()
        .from(mediaItems)
        .where(and(eq(mediaItems.tenantId, tenantId), eq(mediaItems.id, i.ref)));
      key = r?.status === "ready" ? r.storageKey : null;
      mime = r?.mime ?? mime;
    } else if (i.source === "voice") {
      const [r] = await tx
        .select()
        .from(voiceClips)
        .where(and(eq(voiceClips.tenantId, tenantId), eq(voiceClips.id, i.ref)));
      key = r?.status === "ready" ? r.storageKey : null;
      mime = r?.format === "wav" ? "audio/wav" : "audio/mpeg";
    }
  });
  if (!key) throw new Error(`"${i.name}" is no longer in the workspace.`);
  const file = `files/${i.id}.${EXT[mime] ?? "bin"}`;
  const blob = await files().blob(tenantId, key, mime);
  await pipeline(Readable.fromWeb(blob.stream() as never), createWriteStream(path.join(inDir, file)));
  return { file, kind: i.kind as "image" | "video" | "audio", mime };
}

async function putFile(tenantId: string, key: string, src: string) {
  const size = (await stat(src)).size;
  if (size > 64 * 1024 * 1024) {
    // Big videos: append in parts so the whole file is never in memory.
    let first = true;
    for await (const chunk of createReadStream(src, { highWaterMark: 8 * 1024 * 1024 })) {
      if (first) await files().put(tenantId, key, chunk as Buffer);
      else await files().append(tenantId, key, chunk as Buffer);
      first = false;
    }
    return;
  }
  await files().put(tenantId, key, await readFile(src));
}

/** The render container runs as uid 65534: it may read the in folder and write the out folder, nothing else. */
async function openForSandbox(dir: string) {
  await chmod(dir, 0o755);
  await chmod(path.join(dir, "in"), 0o755);
  await chmod(path.join(dir, "in", "files"), 0o755);
  await chmod(path.join(dir, "out"), 0o777);
  const walk = async (d: string) => {
    for (const f of await import("node:fs/promises").then((m) => m.readdir(d, { withFileTypes: true }))) {
      const p = path.join(d, f.name);
      if (f.isDirectory()) await walk(p);
      else await chmod(p, 0o644);
    }
  };
  await walk(path.join(dir, "in"));
}

/** Length of a WAV file from its header, or null. */
export function wavSeconds(b: Uint8Array): number | null {
  if (b.length < 44 || String.fromCharCode(...b.slice(0, 4)) !== "RIFF") return null;
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let off = 12;
  let byteRate = 0;
  while (off + 8 <= b.length) {
    const id = String.fromCharCode(...b.slice(off, off + 4));
    const len = dv.getUint32(off + 4, true);
    if (id === "fmt ") byteRate = dv.getUint32(off + 16, true);
    if (id === "data") return byteRate ? Math.min(len, b.length - off - 8) / byteRate : null;
    off += 8 + len + (len % 2);
  }
  return null;
}

/** About 2.6 spoken words a second, when nothing better is known. */
export function estimateSeconds(text: string): number {
  return Math.max(1, text.split(/\s+/).filter(Boolean).length / 2.6);
}

export type { Cue };
