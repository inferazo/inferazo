"use client";
/**
 * The settings modal's building blocks, Grok Bot style (measured: a 13px grey section label, then a card on #1f1f1f
 * with a hairline #353535 border, radius 12, rows at least 48px with hairline separators; controls on the right:
 * dropdown pills and blue switches). globals.css .gs-*.
 */

export function GsSection({ label, children, id }: { label?: string; children: React.ReactNode; id?: string }) {
  return (
    <section
      className="gs-sec"
      aria-labelledby={label && id ? id : undefined}
      aria-label={label && !id ? label : undefined}
    >
      {label && (
        <h3 className="gs-label" id={id}>
          {label}
        </h3>
      )}
      <div className="gs-card">{children}</div>
    </section>
  );
}

export function GsRow({
  title,
  sub,
  htmlFor,
  children,
  stack,
}: {
  title: React.ReactNode;
  sub?: React.ReactNode;
  /** The control's id, so the title labels it. */
  htmlFor?: string;
  children?: React.ReactNode;
  /** Put the control under the text (a long field) instead of on the right. */
  stack?: boolean;
}) {
  const Title = htmlFor ? "label" : "span";
  return (
    <div className={`gs-row ${stack ? "stack" : ""}`}>
      <div className="gs-text">
        <Title className="gs-title" {...(htmlFor ? { htmlFor } : {})}>
          {title}
        </Title>
        {sub && <span className="gs-sub">{sub}</span>}
      </div>
      {children && <div className="gs-ctl">{children}</div>}
    </div>
  );
}

/** A blue iOS-style switch (role="switch"). */
export function GsSwitch({
  on,
  label,
  disabled,
  onChange,
}: {
  on: boolean;
  label: string;
  disabled?: boolean;
  onChange: (on: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      className="gs-switch"
      aria-checked={on}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!on)}
    >
      <span />
    </button>
  );
}
