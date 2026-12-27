export interface Chunk {
  /** 1-based, inclusive. */
  startLine: number;
  endLine: number;
  text: string;
}

export interface ChunkOptions {
  maxLines?: number;
  maxChars?: number;
  overlapLines?: number;
}

/**
 * Splits source text into overlapping windows for embedding. Windows end at a blank line when one
 * is near the limit, so functions are less likely to be cut in the middle.
 */
export function chunkText(lfText: string, opts: ChunkOptions = {}): Chunk[] {
  const maxLines = opts.maxLines ?? 50;
  const maxChars = opts.maxChars ?? 2400;
  const overlap = Math.min(opts.overlapLines ?? 5, Math.floor(maxLines / 3));
  const lines = lfText.split('\n');
  if (lines.at(-1) === '') lines.pop();
  const chunks: Chunk[] = [];
  let start = 0;
  while (start < lines.length) {
    let end = start;
    let chars = 0;
    while (
      end < lines.length &&
      end - start < maxLines &&
      chars + (lines[end]?.length ?? 0) < maxChars
    ) {
      chars += (lines[end]?.length ?? 0) + 1;
      end++;
    }
    if (end === start) end = start + 1; // a single very long line is still one chunk
    if (end < lines.length) {
      // Prefer to stop after a blank line in the last quarter of the window.
      for (let i = end - 1; i > start + Math.floor((end - start) * 0.75); i--) {
        if ((lines[i] ?? '').trim() === '') {
          end = i + 1;
          break;
        }
      }
    }
    const text = lines.slice(start, end).join('\n');
    if (text.trim() !== '') chunks.push({ startLine: start + 1, endLine: end, text });
    if (end >= lines.length) break;
    start = Math.max(end - overlap, start + 1);
  }
  return chunks;
}
