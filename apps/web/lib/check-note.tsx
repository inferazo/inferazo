import { modelLabel } from "@/lib/privacy";

export interface CheckView {
  model: string;
  status: "ok" | "issues" | "failed";
  issues: string[];
}

/**
 * A checker model's review under an answer (Ask, and bots' replies in rooms). Issues are listed; the answer above is
 * never changed by it. Nothing is shown while no checker is set.
 */
export function CheckNote(p: { check?: CheckView | null; checking?: boolean }) {
  if (p.checking) return <p className="check-note note">Checking this answer…</p>;
  const c = p.check;
  if (!c) return null;
  const who = modelLabel(c.model);
  if (c.status === "failed")
    return <p className="check-note note">The second opinion ({who}) could not check this answer.</p>;
  if (c.status === "ok") return <p className="check-note ok">Second opinion ({who}): no issues found.</p>;
  return (
    <div className="check-note issues" role="note">
      <strong>
        Second opinion ({who}) flagged{" "}
        {c.issues.length === 1 ? "1 possible issue" : `${c.issues.length} possible issues`}:
      </strong>
      <ul>
        {c.issues.map((x) => (
          <li key={x}>{x}</li>
        ))}
      </ul>
      <span className="note">The answer above is unchanged. Check its sources before relying on it.</span>
    </div>
  );
}
