"use client";
import Link from "next/link";
import { useEffect, useState } from "react";
import { api } from "@/lib/client";

export interface SpaceItem {
  id: string;
  name: string;
  kind: string;
  color: string | null;
}

/** The window event the sidebar switcher listens for: fired after a space is made, renamed, archived or brought back. */
export const SPACES_CHANGED = "inferazo:spaces-changed";

export function announceSpacesChanged(): void {
  window.dispatchEvent(new Event(SPACES_CHANGED));
}

/**
 * The sidebar's space switcher (packages/db spaces-schema.ts): which area of the workspace this browser works in.
 * Bots, rooms, chats, documents, memory, routines, pages, docs and computers shown everywhere else are this space's
 * (and items shared into it). Switching reloads the page so every list is read again in the new space.
 */
export function SpaceSwitcher({ initial }: { initial?: { current: string; mine: SpaceItem[] } | null }) {
  const [spaces, setSpaces] = useState<SpaceItem[]>(initial?.mine ?? []);
  const [current, setCurrent] = useState<string>(initial?.current ?? "");
  const hadInitial = !!initial;
  const [err, setErr] = useState("");
  useEffect(() => {
    const load = () =>
      api<{ current: string | null; mine: SpaceItem[] }>("/api/spaces")
        .then((r) => {
          setSpaces(r.mine);
          setCurrent(r.current ?? "");
        })
        .catch(() => {});
    if (!hadInitial) load();
    // The Spaces page announces changes, so a new space appears (and an archived one goes) without a reload.
    window.addEventListener(SPACES_CHANGED, load);
    return () => window.removeEventListener(SPACES_CHANGED, load);
  }, [hadInitial]);
  if (spaces.length === 0) return null;
  const cur = spaces.find((s) => s.id === current);
  return (
    <div className="spacesw">
      <label htmlFor="space-switch" className="sr-only">
        Space
      </label>
      <span className="dot" style={{ background: cur?.color ?? "var(--mu)" }} aria-hidden="true" />
      <select
        id="space-switch"
        value={current}
        title="Switch space"
        onChange={async (e) => {
          const id = e.target.value;
          setErr("");
          try {
            await api("/api/spaces/current", { method: "POST", json: { spaceId: id } });
            setCurrent(id);
            window.location.reload();
          } catch (x) {
            setErr((x as Error).message);
          }
        }}
      >
        {spaces.map((s) => (
          <option key={s.id} value={s.id}>
            {s.name}
            {s.kind === "private" ? " (private)" : ""}
          </option>
        ))}
      </select>
      <Link href="/spaces" className="spacesw-m" title="Manage spaces" aria-label="Manage spaces">
        ⋯
      </Link>
      {err && <p className="err">{err}</p>}
    </div>
  );
}
