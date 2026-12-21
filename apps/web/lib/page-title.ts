import { PAGES } from "./pages";

/** Titles for routes that are not (or no longer) in the sidebar list. */
const EXTRA: Record<string, string> = {
  "/onboarding": "Create a workspace",
  "/accept-invite": "Accept invitation",
  "/profile": "Profile",
  "/profile/memory": "Memory",
  "/help": "Help",
};

/**
 * The browser tab title for a path: "Ask · Inferazo". Sub-pages get their own title ("Invoices: review one"),
 * unknown paths fall back to the longest matching parent, then to "Page not found".
 */
export function pageTitle(path: string): string {
  const clean = (path.split(/[?#]/)[0] ?? "").replace(/\/+$/, "") || "/";
  if (EXTRA[clean]) return `${EXTRA[clean]} · Inferazo`;
  if (clean.startsWith("/help/")) return "Help · Inferazo";
  const exact = PAGES.find((p) => p.href === clean);
  if (exact) return `${exact.title} · Inferazo`;
  const prefix = [...PAGES]
    .filter((p) => p.href !== "/" && clean.startsWith(`${p.href}/`))
    .sort((a, b) => b.href.length - a.href.length)[0];
  if (prefix) {
    // A detail route (/packs/invoices/<id>) uses the sub-page whose example href has the same parent path.
    // Only sub-pages whose href is an example of a dynamic route ("example", "general") stand for detail routes.
    const parentPath = clean.slice(0, clean.lastIndexOf("/"));
    const detail = PAGES.find(
      (p) => p.parent && /\/(example|general)$/.test(p.href) && p.href.slice(0, p.href.lastIndexOf("/")) === parentPath,
    );
    return `${(detail ?? prefix).title} · Inferazo`;
  }
  // Inside the app every real route matches above, so anything else is the 404 page.
  return "Page not found · Inferazo";
}
