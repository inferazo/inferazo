/** Recording length: seconds under a minute, else whole minutes. */
export const lengthText = (s: number | null) =>
  s == null || s <= 0 ? "—" : s < 59.5 ? `${Math.max(1, Math.round(s))} s` : `${Math.round(s / 60)} min`;

/** The limits for an uploaded recording or video (the size is checked here first, the length on the server). */
export const SCRIBE_LIMITS = "Files up to 60 minutes / 500 MB";
export const SCRIBE_MAX_BYTES = 500 * 1024 * 1024;
/** What the file picker offers: audio and the common phone/camera video formats. */
export const SCRIBE_ACCEPT =
  "audio/*,video/mp4,video/quicktime,video/webm,video/x-matroska,.wav,.mp3,.m4a,.webm,.ogg,.flac,.mp4,.mov,.mkv";

/** The list's status line for a note in progress: Transcribing 40% → Drafting note. */
export function progressText(status: string, progress: number | null | undefined): string | null {
  if (status === "transcribing")
    return progress != null && progress > 0 ? `Transcribing ${progress}%` : "Transcribing…";
  if (status === "drafting") return "Drafting note…";
  return null;
}
