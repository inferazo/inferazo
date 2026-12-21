"use client";

export const STATUS: Record<string, { label: string; cls: string }> = {
  queued: { label: "Starting", cls: "" },
  running: { label: "Agent working", cls: "am" },
  ready: { label: "Diff ready for review", cls: "am" },
  needs_you: { label: "Needs you", cls: "rd" },
  approving: { label: "Opening merge request", cls: "am" },
  approved: { label: "Merge request opened", cls: "ok" },
  failed: { label: "Failed", cls: "rd" },
  discarded: { label: "Discarded", cls: "" },
};

export function StatusPill({ s }: { s: string }) {
  const v = STATUS[s] ?? { label: s, cls: "" };
  return <span className={`pill ${v.cls}`}>{v.label}</span>;
}

/** A unified diff with added/removed lines coloured. */
export function Diff({ text }: { text: string }) {
  const lines = text.split("\n");
  return (
    <pre className="diff">
      {lines.map((l, i) => {
        const cls =
          l.startsWith("+++") || l.startsWith("---")
            ? ""
            : l.startsWith("+")
              ? "add"
              : l.startsWith("-")
                ? "del"
                : l.startsWith("@@")
                  ? "hunk"
                  : "";
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: diff lines have no identity
          <span key={i} className={cls}>
            {l}
            {"\n"}
          </span>
        );
      })}
    </pre>
  );
}
