"use client";
import { useRef, useState } from "react";
import { ApiError } from "@/lib/client";
import { Icon } from "./icons";

/** The bot page announces each new final answer from its bot; voice chat waits for it. */
export const ANSWER_EVENT = "iz:bot-answer";

export async function postAudio<T>(url: string, blob: Blob | FormData): Promise<T> {
  let fd = blob as FormData;
  if (blob instanceof Blob) {
    fd = new FormData();
    fd.set("file", new File([blob], "speech.webm", { type: blob.type || "audio/webm" }));
  }
  const res = await fetch(url, { method: "POST", body: fd });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(body.error ?? `Request failed (${res.status})`, res.status, body.code);
  return body as T;
}

export function micError(e: unknown): string {
  const n = (e as { name?: string })?.name;
  if (n === "NotAllowedError") return "The browser didn't allow the microphone. Allow it for this site and try again.";
  if (n === "NotFoundError") return "No microphone was found.";
  return (e as Error)?.message || "The microphone didn't start.";
}

/**
 * Voice activity in the browser: the loudness of the microphone, checked every 50 ms. A turn ends after `silenceMs` of
 * quiet following some speech, or at `maxMs`. Pure enough to test with a fake level source.
 */
export function turnEnded(
  s: { spoke: boolean; quietSince: number | null; startedAt: number },
  now: number,
  silenceMs = 1200,
  maxMs = 30_000,
): boolean {
  if (now - s.startedAt >= maxMs) return true;
  return s.spoke && s.quietSince !== null && now - s.quietSince >= silenceMs;
}

export function levelOf(an: AnalyserNode, buf: Float32Array<ArrayBuffer>): number {
  an.getFloatTimeDomainData(buf);
  let sum = 0;
  for (const v of buf) sum += v * v;
  return Math.sqrt(sum / buf.length);
}

export const SPEAKING_LEVEL = 0.035;

/** Microphone button: speak, and the words go into the message box (our own speech-to-text; audio not kept). */
export function DictateButton({
  botId,
  onText,
  onError,
  disabled,
}: {
  botId: string;
  onText: (t: string) => void;
  onError: (e: string) => void;
  disabled?: boolean;
}) {
  const [state, setState] = useState<"idle" | "recording" | "working">("idle");
  const rec = useRef<MediaRecorder | null>(null);

  async function start() {
    onError("");
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const r = new MediaRecorder(stream);
      const chunks: Blob[] = [];
      r.ondataavailable = (e) => e.data.size && chunks.push(e.data);
      r.onstop = async () => {
        for (const t of stream.getTracks()) t.stop();
        setState("working");
        try {
          const out = await postAudio<{ text: string }>(
            `/api/bots/${botId}/dm/dictate`,
            new Blob(chunks, { type: r.mimeType }),
          );
          if (out.text) onText(out.text);
          else onError("No words were heard.");
        } catch (e) {
          onError((e as Error).message);
        }
        setState("idle");
      };
      rec.current = r;
      r.start();
      setState("recording");
    } catch (e) {
      onError(micError(e));
      setState("idle");
    }
  }

  return (
    <button
      type="button"
      className={`icon-btn bp-ib ${state === "recording" ? "bp-rec" : ""}`}
      aria-label={state === "recording" ? "Stop dictating" : "Dictate"}
      aria-pressed={state === "recording"}
      title={state === "recording" ? "Stop and put the words in the box" : "Dictate a message"}
      disabled={disabled || state === "working"}
      onClick={() => (state === "recording" ? rec.current?.stop() : start())}
    >
      {state === "working" ? <span className="bp-spin" aria-hidden="true" /> : <Icon name="mic" />}
    </button>
  );
}
