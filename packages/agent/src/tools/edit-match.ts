import { numberLines } from './read-file.js';

export interface EditBlock {
  search: string;
  replace: string;
}

export type MatchStrategy = 'exact' | 'whitespace' | 'line_numbers';

export interface AppliedBlock {
  block: number;
  strategy: MatchStrategy;
  /** 1-based line where the replaced text started. */
  startLine: number;
}

export type EditOutcome =
  { ok: true; content: string; applied: AppliedBlock[] } | { ok: false; error: string };

type BlockMatch =
  | { kind: 'found'; content: string; strategy: MatchStrategy; startLine: number }
  | { kind: 'ambiguous'; lines: number[]; strategy: MatchStrategy }
  | { kind: 'none' };

const LINE_NUMBER_PREFIX = /^\s*\d+\s*[|:]\s?/;

/**
 * Applies aider-style search/replace blocks in order to LF-normalised `content`.
 * Each block must match exactly once: first exactly, then ignoring whitespace differences, then
 * after stripping `N | ` prefixes copied from read_file. Nothing is applied unless all blocks match.
 */
export function applyEditBlocks(content: string, blocks: readonly EditBlock[]): EditOutcome {
  const applied: AppliedBlock[] = [];
  let current = content;

  for (const [i, raw] of blocks.entries()) {
    const n = i + 1;
    const search = raw.search.replace(/\r\n/g, '\n');
    const replace = raw.replace.replace(/\r\n/g, '\n');
    if (search.trim() === '') {
      return {
        ok: false,
        error: `Block ${n}: search is empty. Use write_file to create or fully rewrite a file.`,
      };
    }
    if (search === replace) {
      return {
        ok: false,
        error: `Block ${n}: search and replace are identical; nothing would change.`,
      };
    }

    let match = matchBlock(current, search, replace);
    if (match.kind === 'none') {
      const stripped = stripLineNumbers(search, replace);
      if (stripped) {
        match = matchBlock(current, stripped.search, stripped.replace);
        if (match.kind !== 'none') match = { ...match, strategy: 'line_numbers' };
      }
    }

    if (match.kind === 'ambiguous') {
      return {
        ok: false,
        error:
          `Block ${n}: search text matches ${match.lines.length} locations (lines ${match.lines.join(', ')}). ` +
          'Include more surrounding lines so it matches exactly one place.',
      };
    }
    if (match.kind === 'none') {
      return {
        ok: false,
        error: `Block ${n}: search text not found. ${closestMatchHint(current, search)}`,
      };
    }
    current = match.content;
    applied.push({ block: n, strategy: match.strategy, startLine: match.startLine });
  }
  return { ok: true, content: current, applied };
}

function matchBlock(content: string, search: string, replace: string): BlockMatch {
  const exact = findAll(content, search);
  if (exact.length === 1) {
    const at = exact[0] ?? 0;
    return {
      kind: 'found',
      content: content.slice(0, at) + replace + content.slice(at + search.length),
      strategy: 'exact',
      startLine: lineOf(content, at),
    };
  }
  if (exact.length > 1) {
    return { kind: 'ambiguous', lines: exact.map((at) => lineOf(content, at)), strategy: 'exact' };
  }
  return matchWhitespaceInsensitive(content, search, replace);
}

function findAll(haystack: string, needle: string): number[] {
  const out: number[] = [];
  for (let at = haystack.indexOf(needle); at >= 0; at = haystack.indexOf(needle, at + 1)) {
    out.push(at);
  }
  return out;
}

function lineOf(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

const normalize = (line: string) => line.trim().replace(/\s+/g, ' ');
const indentOf = (line: string) => /^[ \t]*/.exec(line)?.[0] ?? '';

/** Drops leading/trailing blank lines from a block. */
function trimBlankLines(lines: string[]): string[] {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start]?.trim() === '') start++;
  while (end > start && lines[end - 1]?.trim() === '') end--;
  return lines.slice(start, end);
}

/** Line-window match where lines compare equal after collapsing whitespace. */
function matchWhitespaceInsensitive(content: string, search: string, replace: string): BlockMatch {
  const fileLines = content.split('\n');
  const searchLines = trimBlankLines(search.split('\n'));
  if (searchLines.length === 0) return { kind: 'none' };
  const target = searchLines.map(normalize);

  const starts: number[] = [];
  for (let s = 0; s + target.length <= fileLines.length; s++) {
    let ok = true;
    for (let j = 0; j < target.length; j++) {
      if (normalize(fileLines[s + j] ?? '') !== target[j]) {
        ok = false;
        break;
      }
    }
    if (ok) starts.push(s);
  }
  if (starts.length > 1) {
    return { kind: 'ambiguous', lines: starts.map((s) => s + 1), strategy: 'whitespace' };
  }
  const s = starts[0];
  if (s === undefined) return { kind: 'none' };

  // Re-indent the replacement from the search block's indentation to the file's.
  const searchIndent = indentOf(searchLines.find((l) => l.trim() !== '') ?? '');
  const fileIndent = indentOf(
    fileLines.slice(s, s + target.length).find((l) => l.trim() !== '') ?? '',
  );
  const replaceLines = replace === '' ? [] : trimBlankLines(replace.replace(/\n$/, '').split('\n'));
  const reindented = replaceLines.map((line) => {
    if (line.trim() === '') return line;
    if (searchIndent === '') return fileIndent + line;
    return line.startsWith(searchIndent) ? fileIndent + line.slice(searchIndent.length) : line;
  });

  const next = [...fileLines.slice(0, s), ...reindented, ...fileLines.slice(s + target.length)];
  return { kind: 'found', content: next.join('\n'), strategy: 'whitespace', startLine: s + 1 };
}

/** If every non-blank search line starts with a read_file-style number prefix, strip them. */
function stripLineNumbers(search: string, replace: string): EditBlock | undefined {
  const lines = search.split('\n').filter((l) => l.trim() !== '');
  if (lines.length === 0 || !lines.every((l) => LINE_NUMBER_PREFIX.test(l))) return undefined;
  const strip = (text: string) =>
    text
      .split('\n')
      .map((l) => l.replace(LINE_NUMBER_PREFIX, ''))
      .join('\n');
  return { search: strip(search), replace: strip(replace) };
}

function bigrams(s: string): Map<string, number> {
  const m = new Map<string, number>();
  for (let i = 0; i < s.length - 1; i++) {
    const g = s.slice(i, i + 2);
    m.set(g, (m.get(g) ?? 0) + 1);
  }
  return m;
}

/** Sørensen–Dice similarity on character bigrams (1 = identical). */
export function similarity(a: string, b: string): number {
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const ga = bigrams(a);
  const gb = bigrams(b);
  let overlap = 0;
  for (const [g, n] of ga) overlap += Math.min(n, gb.get(g) ?? 0);
  return (2 * overlap) / (a.length - 1 + (b.length - 1));
}

/** Points the model at the most similar region so it can copy the real text. */
function closestMatchHint(content: string, search: string): string {
  const fileLines = content.split('\n');
  const target = trimBlankLines(search.split('\n')).map(normalize);
  const window = Math.max(1, target.length);
  let bestScore = 0;
  let bestStart = -1;
  for (let s = 0; s + window <= fileLines.length; s++) {
    let score = 0;
    for (let j = 0; j < window; j++)
      score += similarity(target[j] ?? '', normalize(fileLines[s + j] ?? ''));
    score /= window;
    if (score > bestScore) {
      bestScore = score;
      bestStart = s;
    }
  }
  if (bestStart < 0 || bestScore < 0.3) {
    return 'No similar text exists in the file; read_file it again and copy the exact current lines.';
  }
  const snippet = numberLines(fileLines.slice(bestStart, bestStart + window), bestStart + 1, 300);
  return (
    `Closest match (lines ${bestStart + 1}-${bestStart + window}, ${Math.round(bestScore * 100)}% similar):\n` +
    `${snippet}\nCopy the exact current text (without the "N | " prefixes) into search.`
  );
}
