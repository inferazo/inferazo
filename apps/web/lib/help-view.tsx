import Link from "next/link";
import { Children, isValidElement, type ReactNode } from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { headingId, helpLink } from "./help";

function textOf(n: ReactNode): string {
  return Children.toArray(n)
    .map((c) =>
      typeof c === "string" || typeof c === "number"
        ? String(c)
        : isValidElement<{ children?: ReactNode }>(c)
          ? textOf(c.props.children)
          : "",
    )
    .join("");
}

/**
 * One docs page as HTML. Raw HTML in the Markdown is dropped and images are not shown, so the page loads nothing
 * from outside the app. Links between pages become /help links; links to files that are not help pages show as text.
 */
export function HelpView({ file, markdown }: { file: string; markdown: string }) {
  const heading = (Tag: "h1" | "h2" | "h3" | "h4") =>
    function Heading({ children }: { children?: ReactNode }) {
      return <Tag id={headingId(textOf(children))}>{children}</Tag>;
    };
  const components: Components = {
    h1: heading("h1"),
    h2: heading("h2"),
    h3: heading("h3"),
    h4: heading("h4"),
    img: () => null,
    table: ({ children }) => (
      <div className="md-table">
        <table>{children}</table>
      </div>
    ),
    a: ({ href, children }) => {
      const to = helpLink(file, href ?? "");
      if (!to) return <span>{children}</span>;
      if (to.external)
        return (
          <a href={to.href} target="_blank" rel="noopener noreferrer">
            {children}
          </a>
        );
      return to.href.startsWith("#") ? <a href={to.href}>{children}</a> : <Link href={to.href}>{children}</Link>;
    },
  };
  return (
    <div className="md help">
      <Markdown remarkPlugins={[remarkGfm]} skipHtml components={components}>
        {markdown}
      </Markdown>
    </div>
  );
}
