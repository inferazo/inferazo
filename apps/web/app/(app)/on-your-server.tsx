/**
 * Inferazo Cloud's demo state for areas that run only on an office's own server (sandboxes, local image,
 * video and speech models). Shows what the page does there and why it is off here.
 */
export function OnYourServer(p: { what: string; why: string; children?: React.ReactNode }) {
  return (
    <div className="card" style={{ borderColor: "var(--am)" }}>
      <p>
        <b className="am">Runs on your own server.</b> {p.what}
      </p>
      <p className="note">{p.why}</p>
      {p.children}
      <p className="note">
        On app.inferazo.com this page shows what you get; on an install it works with the office's own hardware.{" "}
        <a href="https://inferazo.com/contact.html" target="_blank" rel="noreferrer">
          Book an install
        </a>
      </p>
    </div>
  );
}

/**
 * A form that can't work on Inferazo Cloud: shown greyed and disabled (every control inside is off), under a
 * "Runs on your own server" line, so people see what it asks for without typing keys that would go nowhere.
 */
export function OffHere(p: { off: boolean; reason?: string | null; children: React.ReactNode }) {
  if (!p.off) return <>{p.children}</>;
  return (
    <div className="off-here">
      <p className="am">
        <b>Runs on your own server.</b> {p.reason?.replace(/^Runs on your own server:\s*/i, "")}
      </p>
      <fieldset disabled aria-disabled="true" style={{ border: 0, padding: 0, margin: 0, opacity: 0.5 }}>
        {p.children}
      </fieldset>
    </div>
  );
}
