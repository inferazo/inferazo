"use client";

export function statusPill(s: string) {
  const cls =
    s === "done" || s === "approved"
      ? "ok"
      : ["waiting_approval", "queued", "running", "pending"].includes(s)
        ? "am"
        : "rd";
  return <span className={`pill ${cls}`}>{s.replace("_", " ")}</span>;
}

export function took(a: string | null, b: string | null) {
  if (!a || !b) return "—";
  const s = Math.max(0, Math.round((new Date(b).getTime() - new Date(a).getTime()) / 1000));
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
}

/**
 * The bot list with `saved` in it (replaced if it is already there, else added), kept in name order like the
 * server's. A bot just returned by POST/PATCH has no waiting count, routines or last run yet: those default to none.
 */
export function upsertBot<
  T extends { id: string; name: string; waiting?: number; routines?: unknown[]; lastRun?: unknown },
>(list: T[], saved: Omit<T, "waiting" | "routines" | "lastRun"> & Partial<T>): T[] {
  const prev = list.find((b) => b.id === saved.id);
  const row = { waiting: 0, routines: [], lastRun: null, ...prev, ...saved } as unknown as T;
  return [...list.filter((b) => b.id !== saved.id), row].sort((a, b) => a.name.localeCompare(b.name));
}
