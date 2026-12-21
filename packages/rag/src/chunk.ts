/**
 * Chunking as in the RAG-frameworks test that scored 23/24 (FACTS.md, "RAG and agent frameworks on one
 * local model", 16 Dec 2026): about 1,000 characters with 100 overlap (LangChain's
 * RecursiveCharacterTextSplitter defaults), top_k 4 at query time.
 */
export const CHUNK_SIZE = 1000;
export const CHUNK_OVERLAP = 100;
export const TOP_K = 4;

export interface PageText {
  page: number | null;
  text: string;
}

export interface Chunk {
  index: number;
  page: number | null;
  text: string;
}

const SEPARATORS = ["\n\n", "\n", ". ", " ", ""];

function splitRecursive(text: string, size: number, seps: string[]): string[] {
  if (text.length <= size) return [text];
  const [sep, ...rest] = seps;
  if (sep === undefined) return [text];
  if (sep === "") {
    const out: string[] = [];
    for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
    return out;
  }
  const parts = text.split(sep);
  const out: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const piece = (parts[i] ?? "") + (i < parts.length - 1 ? sep : "");
    if (piece.length > size) out.push(...splitRecursive(piece, size, rest));
    else out.push(piece);
  }
  return out;
}

/** Greedy merge of small pieces up to `size`, carrying `overlap` characters into the next chunk. */
export function chunkText(text: string, size = CHUNK_SIZE, overlap = CHUNK_OVERLAP): string[] {
  const clean = text
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .trim();
  if (!clean) return [];
  const pieces = splitRecursive(clean, size, SEPARATORS);
  const chunks: string[] = [];
  let cur = "";
  for (const p of pieces) {
    if (cur.length + p.length > size && cur.trim()) {
      chunks.push(cur.trim());
      const tail = cur.slice(Math.max(0, cur.length - overlap));
      // Start the overlap at a word boundary when there is one.
      const ws = tail.search(/\s/);
      const carry = ws >= 0 ? tail.slice(ws + 1) : tail;
      cur = carry.length + p.length <= size ? carry + p : p;
    } else {
      cur += p;
    }
  }
  if (cur.trim()) chunks.push(cur.trim());
  return chunks;
}

/** Chunk each page separately so every chunk keeps its page number for citations. */
export function chunkPages(pages: PageText[], size = CHUNK_SIZE, overlap = CHUNK_OVERLAP): Chunk[] {
  const out: Chunk[] = [];
  for (const p of pages) {
    for (const text of chunkText(p.text, size, overlap)) out.push({ index: out.length, page: p.page, text });
  }
  return out;
}
