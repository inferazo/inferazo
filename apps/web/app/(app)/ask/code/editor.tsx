"use client";
import { useEffect, useRef } from "react";

/**
 * The workspace's code editor: CodeMirror 6 (MIT), loaded in the browser only. `value` replaces the document when it
 * changes from outside (the agent edited the file, or another file was opened); typing reports through onChange.
 * Ctrl/Cmd+S calls onSave.
 */
export function CodeEditor({
  path,
  value,
  onChange,
  onSave,
  readOnly = false,
}: {
  path: string;
  value: string;
  onChange: (v: string) => void;
  onSave: () => void;
  readOnly?: boolean;
}) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<import("@codemirror/view").EditorView | null>(null);
  const cb = useRef({ onChange, onSave });
  cb.current = { onChange, onSave };
  const external = useRef(value);

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new editor per file (language, read-only); value is synced below
  useEffect(() => {
    let dead = false;
    (async () => {
      const [{ basicSetup }, { EditorView, keymap }, { EditorState }, { oneDark }] = await Promise.all([
        import("codemirror"),
        import("@codemirror/view"),
        import("@codemirror/state"),
        import("@codemirror/theme-one-dark"),
      ]);
      const lang = await language(path);
      if (dead || !host.current) return;
      view.current?.destroy();
      const v = new EditorView({
        parent: host.current,
        state: EditorState.create({
          doc: value,
          extensions: [
            basicSetup,
            oneDark,
            ...(lang ? [lang] : []),
            EditorState.readOnly.of(readOnly),
            keymap.of([
              {
                key: "Mod-s",
                preventDefault: true,
                run: () => {
                  cb.current.onSave();
                  return true;
                },
              },
            ]),
            EditorView.updateListener.of((u) => {
              if (u.docChanged) cb.current.onChange(u.state.doc.toString());
            }),
            EditorView.theme({ "&": { height: "100%", fontSize: "13px" }, ".cm-scroller": { overflow: "auto" } }),
          ],
        }),
      });
      view.current = v;
      external.current = value;
    })();
    return () => {
      dead = true;
      view.current?.destroy();
      view.current = null;
    };
  }, [path, readOnly]);

  // Replace the text when the value changes from outside (not from typing).
  useEffect(() => {
    const v = view.current;
    if (!v || value === external.current) return;
    external.current = value;
    if (v.state.doc.toString() === value) return;
    v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: value } });
  }, [value]);

  return <div ref={host} style={{ height: "100%", minHeight: 0 }} data-testid="code-editor" />;
}

async function language(p: string) {
  const ext = p.split(".").pop()?.toLowerCase() ?? "";
  switch (ext) {
    case "js":
    case "mjs":
    case "cjs":
    case "jsx":
      return (await import("@codemirror/lang-javascript")).javascript({ jsx: true });
    case "ts":
    case "tsx":
      return (await import("@codemirror/lang-javascript")).javascript({ jsx: true, typescript: true });
    case "py":
      return (await import("@codemirror/lang-python")).python();
    case "html":
    case "htm":
      return (await import("@codemirror/lang-html")).html();
    case "css":
      return (await import("@codemirror/lang-css")).css();
    case "json":
      return (await import("@codemirror/lang-json")).json();
    case "md":
    case "markdown":
      return (await import("@codemirror/lang-markdown")).markdown();
    default:
      return null;
  }
}
