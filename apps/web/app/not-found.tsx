import Link from "next/link";

export const metadata = { title: "Page not found · Inferazo" };

/** 404 outside the app (signed out, or a path no layout handles). */
export default function NotFound() {
  return (
    <div className="center">
      <div className="box nf" style={{ padding: 24 }}>
        <div className="logo">
          <span className="lw">
            <s />
            <span>Inferazo</span>
          </span>
        </div>
        <div className="code">404</div>
        <h1>This page doesn't exist</h1>
        <p className="note">The address may be mistyped, or the page has moved.</p>
        <Link className="btn" href="/ask">
          Back to Inferazo
        </Link>
      </div>
    </div>
  );
}
