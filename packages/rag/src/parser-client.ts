export interface ParsedPage {
  page: number;
  text: string;
  tables: string[][][];
  engine: string;
}

export interface ParsedDocument {
  kind: string;
  pages: ParsedPage[];
}

export class ParserError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "ParserError";
  }
}

/** Client for services/parser. Tables are appended to the page text as pipe rows so they are searchable. */
export async function parseDocument(parserUrl: string, filename: string, data: Uint8Array): Promise<ParsedDocument> {
  const form = new FormData();
  form.append("file", new Blob([data as BlobPart]), filename);
  const res = await fetch(`${parserUrl.replace(/\/+$/, "")}/parse`, { method: "POST", body: form });
  if (!res.ok) {
    let detail = "";
    try {
      detail = ((await res.json()) as { detail?: string }).detail ?? "";
    } catch {}
    throw new ParserError(detail || `Parser returned ${res.status}`, res.status);
  }
  return (await res.json()) as ParsedDocument;
}

export function pageSearchText(p: ParsedPage): string {
  if (!p.tables.length) return p.text;
  const tableText = p.tables.map((t) => t.map((r) => r.join(" | ")).join("\n")).join("\n\n");
  // python-docx already inlines tables into the text; skip duplicates.
  return p.text.includes(tableText) ? p.text : `${p.text}\n\n${tableText}`;
}
