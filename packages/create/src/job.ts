/**
 * The hand-off between the web app and the render container: the web app writes job.json and the input files into
 * the job's "in" folder (mounted read-only), the container writes its files and result.json into "out". Nothing
 * else passes between them: the container has no network and no other mounts.
 */
import type { Cue, Word } from "./captions.ts";
import type { Brand, Spec } from "./schema.ts";

export interface JobInput {
  /** Path relative to the in folder ("files/in1.png"). */
  file: string;
  kind: "image" | "video" | "audio";
  mime: string;
}

export interface RenderJob {
  version: 1;
  spec: Spec;
  brand: Brand;
  inputs: Record<string, JobInput>;
  /** Video: narration per scene index (file relative to the in folder, its length in seconds). */
  narration?: Record<string, { file: string; seconds: number }>;
  /** Video: word timings of each scene's narration, from the start of that narration. */
  sceneWords?: Record<string, Word[]>;
  /** Clips and captions: caption cues on the source recording's clock. */
  cues?: Cue[];
  /** Frames per second for videos (default 30). */
  fps?: number;
}

export interface OutputFile {
  name: string;
  mime: string;
  bytes: number;
  role: "slide" | "pdf" | "video" | "poster" | "clip" | "captions";
  width?: number;
  height?: number;
  seconds?: number;
  /** Clips: the clip's title; slides: the slide's heading. */
  title?: string;
}

export interface RenderResult {
  ok: boolean;
  files: OutputFile[];
  error?: string;
  /** Seconds the render took. */
  took: number;
}

export const JOB_FILE = "job.json";
export const RESULT_FILE = "result.json";
