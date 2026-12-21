/**
 * ffmpeg and ffprobe, run as separate programs (the render image ships an LGPL build: H.264 through OpenH264, ASS
 * captions through libass). Arguments are always arrays (no shell), built here from checked specs and numbers.
 */
import { spawn } from "node:child_process";

export const FFMPEG = process.env.FFMPEG_PATH || "ffmpeg";
export const FFPROBE = process.env.FFPROBE_PATH || "ffprobe";

export class ToolError extends Error {}

export function run(
  cmd: string,
  args: string[],
  o: { input?: NodeJS.ReadableStream; timeoutMs?: number } = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: [o.input ? "pipe" : "ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    p.stdout?.on("data", (b: Buffer) => {
      out += b.toString();
      if (out.length > 4_000_000) out = out.slice(-2_000_000);
    });
    p.stderr?.on("data", (b: Buffer) => {
      err += b.toString();
      if (err.length > 200_000) err = err.slice(-100_000);
    });
    const t = o.timeoutMs ? setTimeout(() => p.kill("SIGKILL"), o.timeoutMs) : null;
    p.on("error", (e) => reject(new ToolError(`${cmd}: ${e.message}`)));
    p.on("close", (code) => {
      if (t) clearTimeout(t);
      if (code === 0) resolve(out);
      else reject(new ToolError(`${cmd} exited ${code}: ${err.split("\n").slice(-6).join(" | ").slice(0, 600)}`));
    });
    if (o.input && p.stdin) o.input.pipe(p.stdin);
  });
}

/** A writable ffmpeg process fed JPEG frames on stdin (image2pipe). */
export function frameEncoder(args: string[]) {
  const p = spawn(FFMPEG, args, { stdio: ["pipe", "ignore", "pipe"] });
  let err = "";
  p.stderr.on("data", (b: Buffer) => {
    err += b.toString();
    if (err.length > 100_000) err = err.slice(-50_000);
  });
  const done = new Promise<void>((resolve, reject) => {
    p.on("error", (e) => reject(new ToolError(`ffmpeg: ${e.message}`)));
    p.on("close", (code) =>
      code === 0 ? resolve() : reject(new ToolError(`ffmpeg exited ${code}: ${err.split("\n").slice(-6).join(" | ")}`)),
    );
  });
  return {
    async write(buf: Buffer): Promise<void> {
      if (!p.stdin.write(buf)) await new Promise<void>((r) => p.stdin.once("drain", () => r()));
    },
    async end(): Promise<void> {
      p.stdin.end();
      await done;
    },
    kill() {
      p.kill("SIGKILL");
    },
  };
}

let encoders: string | null = null;

/** The H.264 encoder this ffmpeg has: OpenH264 in the render image; libx264 or VideoToolbox on a developer's machine. */
export async function videoCodecArgs(): Promise<string[]> {
  if (encoders === null) encoders = await run(FFMPEG, ["-hide_banner", "-encoders"]).catch(() => "");
  if (/\blibopenh264\b/.test(encoders))
    return ["-c:v", "libopenh264", "-b:v", "6M", "-maxrate", "8M", "-bufsize", "8M"];
  if (/\blibx264\b/.test(encoders)) return ["-c:v", "libx264", "-preset", "veryfast", "-crf", "20"];
  if (/\bh264_videotoolbox\b/.test(encoders)) return ["-c:v", "h264_videotoolbox", "-b:v", "6M"];
  return ["-c:v", "mpeg4", "-q:v", "3"];
}

export interface Probe {
  seconds: number;
  width: number;
  height: number;
  videoCodec: string | null;
  audioCodec: string | null;
  hasAudio: boolean;
}

export async function probe(file: string): Promise<Probe> {
  const out = await run(FFPROBE, ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", file]);
  const j = JSON.parse(out) as {
    format?: { duration?: string };
    streams?: { codec_type?: string; codec_name?: string; width?: number; height?: number; duration?: string }[];
  };
  const v = j.streams?.find((s) => s.codec_type === "video");
  const a = j.streams?.find((s) => s.codec_type === "audio");
  return {
    seconds: Number(j.format?.duration ?? v?.duration ?? a?.duration ?? 0) || 0,
    width: v?.width ?? 0,
    height: v?.height ?? 0,
    videoCodec: v?.codec_name ?? null,
    audioCodec: a?.codec_name ?? null,
    hasAudio: !!a,
  };
}

/** An ffmpeg filter-graph path argument: escape the characters the filter parser treats specially. */
export function filterPath(p: string): string {
  return p
    .replace(/\\/g, "\\\\")
    .replace(/:/g, "\\:")
    .replace(/'/g, "\\'")
    .replace(/,/g, "\\,")
    .replace(/\[/g, "\\[")
    .replace(/]/g, "\\]");
}

/** Scale and crop (or pad) to exactly w×h. mode "cover" crops, "contain" pads with black. */
export function fitFilter(w: number, h: number, mode: "cover" | "contain" = "cover"): string {
  return mode === "cover"
    ? `scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},setsar=1`
    : `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2,setsar=1`;
}
