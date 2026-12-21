import Link from "next/link";

export const metadata = { title: "Page not found · Inferazo" };

/** 404 inside the app shell: the sidebar stays, so every page is one click away. */
export default function NotFound() {
  return (
    <div className="nf">
      <div className="code">404</div>
      <h1>This page doesn't exist</h1>
      <p className="note">The address may be mistyped, or the page has moved. Use the menu, or go back to Ask.</p>
      <div className="row">
        <Link className="btn" href="/ask">
          Go to Ask
        </Link>
        <Link className="btn g" href="/status">
          Status
        </Link>
      </div>
    </div>
  );
}
