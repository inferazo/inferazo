/** Tiny DOM and Tauri helpers for the app's own pages (no innerHTML with data: text goes in as text). */

type Attrs = Record<string, string | boolean | ((e: Event) => void) | undefined>;

export function h(tag: string, attrs: Attrs = {}, ...kids: (Node | string | null | undefined | false)[]): HTMLElement {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === false) continue;
    if (typeof v === "function") el.addEventListener(k.replace(/^on/, ""), v);
    else if (v === true) el.setAttribute(k, "");
    else el.setAttribute(k, v);
  }
  for (const k of kids) if (k !== null && k !== undefined && k !== false) el.append(k);
  return el;
}

interface TauriGlobal {
  core: { invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> };
  event: { listen<T>(name: string, cb: (e: { payload: T }) => void): Promise<() => void> };
}
const tauri = () => (window as unknown as { __TAURI__: TauriGlobal }).__TAURI__;

export const invoke = <T>(cmd: string, args?: Record<string, unknown>) => tauri().core.invoke<T>(cmd, args);
export const listen = <T>(name: string, cb: (p: T) => void) => tauri().event.listen<T>(name, (e) => cb(e.payload));

export const errText = (e: unknown) => (typeof e === "string" ? e : ((e as Error)?.message ?? String(e)));
