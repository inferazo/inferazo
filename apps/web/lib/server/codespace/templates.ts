/**
 * Project templates. Each one runs its preview from the project's own files with the base path the workspace gives it
 * (IZ_BASE = /ask/code/preview/<id>/<key>/) on IZ_PORT, so the preview works behind the app's own address with live
 * reload. Dependencies are the template's own; the agent needs a person's approval to add others.
 */
export interface DevConfig {
  command: string;
  port: number;
  /** The server cannot take a base path: the preview strips it before forwarding (FastAPI uses --root-path). */
  stripBase?: boolean;
}

export interface Template {
  key: TemplateKey;
  name: string;
  blurb: string;
  dev: DevConfig;
  /** Needs iz-setup (npm install / pip install) before the preview can start. */
  setup: boolean;
  files: Record<string, string>;
}

export type TemplateKey = "static" | "react-vite" | "nextjs" | "fastapi";

const gitignore = "node_modules/\ndist/\n.next/\n.venv/\n__pycache__/\n.pytest_cache/\n";

const reactVite: Template = {
  key: "react-vite",
  name: "React + Vite",
  blurb: "A React app with Vite, Vitest and Testing Library.",
  dev: { command: "exec vite", port: 5173 },
  setup: true,
  files: {
    ".gitignore": gitignore,
    "package.json": `${JSON.stringify(
      {
        name: "app",
        private: true,
        version: "0.1.0",
        type: "module",
        scripts: { dev: "vite", build: "vite build", test: "vitest run" },
        dependencies: { react: "^19.3.1", "react-dom": "^19.3.1" },
        devDependencies: {
          "@testing-library/react": "^16.3.3",
          "@vitejs/plugin-react": "^6.3.1",
          jsdom: "^31.3.0",
          vite: "^8.4.4",
          vitest: "^5.1.2",
        },
      },
      null,
      2,
    )}\n`,
    "vite.config.js": `import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// IZ_BASE and IZ_PORT are set by the Inferazo workspace so the preview works at its own address; elsewhere the
// defaults apply.
export default defineConfig({
  base: process.env.IZ_BASE || "/",
  plugins: [react()],
  server: { host: "127.0.0.1", port: Number(process.env.IZ_PORT || 5173), strictPort: true, allowedHosts: true },
  test: { environment: "jsdom" },
});
`,
    "index.html": `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>My app</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/src/main.jsx"></script>
  </body>
</html>
`,
    "src/main.jsx": `import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App.jsx";
import "./App.css";

createRoot(document.getElementById("root")).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
`,
    "src/App.jsx": `import { useState } from "react";

export default function App() {
  const [count, setCount] = useState(0);
  return (
    <main className="app">
      <h1>Hello from React + Vite</h1>
      <p>Edit <code>src/App.jsx</code> or ask the agent to change it.</p>
      <button type="button" onClick={() => setCount((c) => c + 1)}>
        Clicked {count} times
      </button>
    </main>
  );
}
`,
    "src/App.css": `:root {
  font-family: system-ui, sans-serif;
  color: #1f2328;
  background: #ffffff;
}
.app {
  max-width: 40rem;
  margin: 3rem auto;
  padding: 0 1rem;
}
button {
  font: inherit;
  padding: 0.5rem 1rem;
  border-radius: 6px;
  border: 1px solid #d0d7de;
  background: #f6f8fa;
  cursor: pointer;
}
`,
    "src/App.test.jsx": `import { fireEvent, render, screen } from "@testing-library/react";
import { expect, test } from "vitest";
import App from "./App.jsx";

test("counts clicks", () => {
  render(<App />);
  fireEvent.click(screen.getByRole("button"));
  expect(screen.getByRole("button").textContent).toBe("Clicked 1 times");
});
`,
    "README.md":
      "# My app\n\nReact + Vite. `npm run dev` for the dev server, `npm test` for the tests, `npm run build` to build.\n",
  },
};

const nextjs: Template = {
  key: "nextjs",
  name: "Next.js",
  blurb: "A Next.js app (App Router). Needs the most memory of the templates.",
  // biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion, not a JS template
  dev: { command: "exec next dev -H 127.0.0.1 -p ${IZ_PORT:-3000}", port: 3000 },
  setup: true,
  files: {
    ".gitignore": gitignore,
    "package.json": `${JSON.stringify(
      {
        name: "app",
        private: true,
        version: "0.1.0",
        type: "module",
        scripts: { dev: "next dev", build: "next build", start: "next start", test: "node --test tests/" },
        dependencies: { next: "^16.5.3", react: "^19.3.1", "react-dom": "^19.3.1" },
      },
      null,
      2,
    )}\n`,
    "next.config.mjs": `// IZ_BASE is set by the Inferazo workspace so the preview works at its own address; elsewhere there is no base path.
const base = (process.env.IZ_BASE || "").replace(/\\/$/, "");

/** @type {import('next').NextConfig} */
export default { basePath: base, devIndicators: false };
`,
    "app/layout.jsx": `import "./globals.css";

export const metadata = { title: "My app" };

export default function RootLayout({ children }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
`,
    "app/page.jsx": `import { greeting } from "../lib/greeting.mjs";

export default function Page() {
  return (
    <main className="app">
      <h1>{greeting("Next.js")}</h1>
      <p>Edit <code>app/page.jsx</code> or ask the agent to change it.</p>
    </main>
  );
}
`,
    "app/globals.css": `body { font-family: system-ui, sans-serif; margin: 0; color: #1f2328; }
.app { max-width: 40rem; margin: 3rem auto; padding: 0 1rem; }
`,
    // biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion, not a JS template
    "lib/greeting.mjs": "export function greeting(name) {\n  return `Hello from ${name}`;\n}\n",
    "tests/greeting.test.mjs": `import assert from "node:assert/strict";
import { test } from "node:test";
import { greeting } from "../lib/greeting.mjs";

test("greets", () => {
  assert.equal(greeting("Next.js"), "Hello from Next.js");
});
`,
    "jsconfig.json": `{ "compilerOptions": { "baseUrl": "." } }\n`,
    "README.md": "# My app\n\nNext.js. `npm run dev`, `npm test`, `npm run build`.\n",
  },
};

const fastapi: Template = {
  key: "fastapi",
  name: "Python FastAPI",
  blurb: "An API with FastAPI, pytest and the interactive docs at /docs.",
  dev: {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion, not a JS template
    command: 'exec uvicorn main:app --host 127.0.0.1 --port "${IZ_PORT:-8000}" --reload --root-path "${IZ_BASE%/}"',
    port: 8000,
    stripBase: true,
  },
  setup: true,
  files: {
    ".gitignore": gitignore,
    "requirements.txt": "fastapi>=0.168,<1\nuvicorn>=0.58\npytest>=9\nhttpx>=0.29\n",
    "main.py": `from fastapi import FastAPI
from fastapi.responses import HTMLResponse

app = FastAPI(title="My API")


@app.get("/", response_class=HTMLResponse)
def home() -> str:
    return "<h1>My API</h1><p>See the <a href='docs'>interactive docs</a>.</p>"


@app.get("/api/health")
def health() -> dict:
    return {"ok": True}
`,
    "tests/__init__.py": "",
    "tests/test_main.py": `from fastapi.testclient import TestClient

from main import app

client = TestClient(app)


def test_health():
    r = client.get("/api/health")
    assert r.status_code == 200
    assert r.json() == {"ok": True}
`,
    "pytest.ini": "[pytest]\ntestpaths = tests\npythonpath = .\n",
    "README.md": "# My API\n\nFastAPI. `uvicorn main:app --reload` to run, `pytest` for the tests.\n",
  },
};

const staticSite: Template = {
  key: "static",
  name: "Static HTML + JS",
  blurb: "Plain HTML, CSS and JavaScript. Nothing to install; the preview reloads on every save.",
  dev: { command: "exec iz-static /work", port: 5173 },
  setup: false,
  files: {
    "index.html": `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>My page</title>
    <link rel="stylesheet" href="style.css" />
  </head>
  <body>
    <main>
      <h1>Hello</h1>
      <p>Edit <code>index.html</code> or ask the agent to change it.</p>
      <button type="button" id="hello">Say hello</button>
      <p id="out"></p>
    </main>
    <script src="app.js"></script>
  </body>
</html>
`,
    "style.css": `body { font-family: system-ui, sans-serif; margin: 0; color: #1f2328; }
main { max-width: 40rem; margin: 3rem auto; padding: 0 1rem; }
button { font: inherit; padding: 0.5rem 1rem; }
`,
    "app.js": `document.getElementById("hello").addEventListener("click", () => {
  document.getElementById("out").textContent = "Hello!";
});
`,
    "README.md": "# My page\n\nPlain HTML, CSS and JavaScript.\n",
  },
};

export const TEMPLATES: Record<TemplateKey, Template> = {
  static: staticSite,
  "react-vite": reactVite,
  nextjs,
  fastapi,
};

export function isTemplate(k: unknown): k is TemplateKey {
  return typeof k === "string" && k in TEMPLATES;
}

/** What an uploaded or cloned project looks like, and how to preview it (best effort; the person can change it). */
export function detect(files: { has(p: string): boolean; read(p: string): string | null }): {
  template: TemplateKey | null;
  dev: DevConfig | null;
  setup: boolean;
} {
  const pkgRaw = files.has("package.json") ? files.read("package.json") : null;
  if (pkgRaw) {
    let pkg: Record<string, any> = {};
    try {
      pkg = JSON.parse(pkgRaw);
    } catch {}
    const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
    if (deps.next)
      return {
        template: "nextjs",
        // biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion, not a JS template
        dev: { command: 'exec next dev -H 127.0.0.1 -p "${IZ_PORT:-3000}"', port: 3000, stripBase: true },
        setup: true,
      };
    if (deps.vite)
      return {
        template: "react-vite",
        dev: {
          // biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion, not a JS template
          command: 'exec vite --host 127.0.0.1 --port "${IZ_PORT:-5173}" --strictPort --base "$IZ_BASE"',
          port: 5173,
        },
        setup: true,
      };
    if (pkg.scripts?.dev)
      return { template: null, dev: { command: "exec npm run dev", port: 3000, stripBase: true }, setup: true };
    return { template: null, dev: null, setup: true };
  }
  const py = files.has("requirements.txt") || files.has("pyproject.toml");
  if (py) {
    const req = `${files.read("requirements.txt") ?? ""}${files.read("pyproject.toml") ?? ""}`.toLowerCase();
    if (req.includes("fastapi") && files.has("main.py")) return { template: "fastapi", dev: fastapi.dev, setup: true };
    return { template: null, dev: null, setup: true };
  }
  if (files.has("index.html")) return { template: "static", dev: staticSite.dev, setup: false };
  return { template: null, dev: null, setup: false };
}
