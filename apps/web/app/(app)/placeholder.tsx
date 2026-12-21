import { MILESTONE_LABEL, pageByKey } from "@/lib/pages";

/** Screen for a mock-up page that a later milestone builds. */
export function Placeholder({ k }: { k: string }) {
  const p = pageByKey(k);
  return (
    <>
      <h1>{p.title}</h1>
      <p className="note">Coming in {MILESTONE_LABEL[p.milestone]}</p>
      <div className="card">
        <p>{p.summary}</p>
        <p className="note">
          This page is laid out in the product plan's mock-ups. Its route and place in the sidebar are fixed now so
          later milestones fill it in.
        </p>
      </div>
    </>
  );
}
