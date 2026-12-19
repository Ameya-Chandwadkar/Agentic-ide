import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import type { ToolConfig } from '../config.js';
import { IgnoreMatcher } from '../workspace/ignore.js';
import { decodeText, isProbablyBinary, toLf } from '../workspace/text-file.js';
import type { Workspace } from '../workspace/workspace.js';

export interface RepoMapOptions {
  /** Output budget in characters (~4 chars per token). Default 4000. */
  maxChars?: number;
  /** Files larger than this are listed without symbols. Default 200 KB. */
  maxFileBytes?: number;
  /** Cap on files visited. Default 2000. */
  maxFiles?: number;
  maxSymbolsPerFile?: number;
}

export interface FileSymbols {
  path: string;
  symbols: string[];
}

type Extractor = readonly RegExp[];

const TS_JS: Extractor = [
  /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?|class|interface|enum)\s+([A-Za-z_$][\w$]*)/,
  /^\s*(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*(?:<[^=]*>)?\s*=/,
  /^\s*(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]+)?=>/,
];
const PYTHON: Extractor = [/^\s*(?:async\s+)?(?:def|class)\s+([A-Za-z_]\w*)/];
const RUST: Extractor = [
  /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:fn|struct|enum|trait|type|mod)\s+([A-Za-z_]\w*)/,
  /^\s*impl(?:<[^>]*>)?\s+(?:[\w:<>,\s]+\s+for\s+)?([A-Za-z_]\w*)/,
];
const GO: Extractor = [
  /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/,
  /^type\s+([A-Za-z_]\w*)\s+(?:struct|interface)/,
];
const JAVA_LIKE: Extractor = [
  /^\s*(?:public|private|protected|internal|static|final|abstract|sealed|\s)*(?:class|interface|enum|record|struct)\s+([A-Za-z_]\w*)/,
];

const BY_EXTENSION: Record<string, Extractor> = {
  '.ts': TS_JS,
  '.tsx': TS_JS,
  '.js': TS_JS,
  '.jsx': TS_JS,
  '.mjs': TS_JS,
  '.cjs': TS_JS,
  '.py': PYTHON,
  '.rs': RUST,
  '.go': GO,
  '.java': JAVA_LIKE,
  '.kt': JAVA_LIKE,
  '.cs': JAVA_LIKE,
};

/** Languages the map understands; other text files are listed by name only. */
export function supportedExtensions(): string[] {
  return Object.keys(BY_EXTENSION);
}

/** Extracts a short signature line per declaration. Exposed for tests. */
export function extractSymbols(relPath: string, lfText: string, maxSymbols = 40): string[] {
  const extractors = BY_EXTENSION[path.extname(relPath).toLowerCase()];
  if (!extractors) return [];
  const out: string[] = [];
  let inBlockComment = false;
  for (const line of lfText.split('\n')) {
    const trimmed = line.trim();
    if (inBlockComment) {
      if (trimmed.includes('*/')) inBlockComment = false;
      continue;
    }
    if (trimmed.startsWith('/*')) {
      if (!trimmed.includes('*/')) inBlockComment = true;
      continue;
    }
    if (trimmed === '' || trimmed.startsWith('//') || trimmed.startsWith('#')) continue;
    if (!extractors.some((re) => re.test(line))) continue;
    // Keep the declaration header only: drop bodies and trailing comments.
    const header = trimmed.replace(/\s*[{:]\s*$/, '').replace(/\s*\{.*$/, '');
    const indent = line.length - line.trimStart().length;
    const nested = indent > 0 ? '  ' : '';
    out.push(`${nested}${header.length > 110 ? `${header.slice(0, 107)}...` : header}`);
    if (out.length >= maxSymbols) break;
  }
  return out;
}

/**
 * A compact outline of the workspace: file tree order, with the top-level declarations of each
 * source file. Regex-based extraction (see docs/decisions.md): cheap, offline, and good enough for
 * orienting a small model. Files that don't fit the budget are listed by name only.
 */
export async function buildRepoMap(
  workspace: Workspace,
  config: ToolConfig,
  opts: RepoMapOptions = {},
): Promise<string> {
  const maxChars = opts.maxChars ?? 4000;
  const maxFileBytes = opts.maxFileBytes ?? 200 * 1024;
  const maxFiles = opts.maxFiles ?? 2000;
  const maxSymbols = opts.maxSymbolsPerFile ?? 25;
  const ignore = new IgnoreMatcher(workspace.root, config.ignoredPaths);

  const files: string[] = [];
  const walk = async (relDir: string): Promise<void> => {
    if (files.length >= maxFiles) return;
    const abs = relDir === '' ? workspace.root : path.join(workspace.root, relDir);
    let entries;
    try {
      entries = await readdir(abs, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    const dirs: string[] = [];
    for (const e of entries) {
      const rel = relDir === '' ? e.name : `${relDir}/${e.name}`;
      if (e.isSymbolicLink()) continue;
      const isDir = e.isDirectory();
      if (!isDir && !e.isFile()) continue;
      if (await ignore.isIgnored(rel, isDir)) continue;
      if (isDir) dirs.push(rel);
      else files.push(rel);
    }
    for (const d of dirs) await walk(d);
  };
  await walk('');
  if (files.length === 0) return '(workspace is empty)';

  // Source files first would hide the layout; keep tree order but spend the budget on source files.
  const parsed: FileSymbols[] = [];
  for (const rel of files) {
    if (!BY_EXTENSION[path.extname(rel).toLowerCase()]) {
      parsed.push({ path: rel, symbols: [] });
      continue;
    }
    try {
      const abs = path.join(workspace.root, rel);
      if ((await stat(abs)).size > maxFileBytes) {
        parsed.push({ path: rel, symbols: [] });
        continue;
      }
      const buf = await readFile(abs);
      if (isProbablyBinary(buf)) {
        parsed.push({ path: rel, symbols: [] });
        continue;
      }
      parsed.push({
        path: rel,
        symbols: extractSymbols(rel, toLf(decodeText(buf.toString('utf8')).text), maxSymbols),
      });
    } catch {
      parsed.push({ path: rel, symbols: [] });
    }
  }

  const lines: string[] = [];
  let used = 0;
  let omitted = 0;
  for (const f of parsed) {
    const block = [f.path, ...f.symbols.map((s) => `  ${s}`)];
    const size = block.reduce((n, l) => n + l.length + 1, 0);
    if (used + size > maxChars) {
      // Out of room for symbols: still list the path (cheap) while there is any space left.
      if (used + f.path.length + 1 <= maxChars) {
        lines.push(f.path);
        used += f.path.length + 1;
      } else {
        omitted++;
      }
      continue;
    }
    lines.push(...block);
    used += size;
  }
  if (omitted > 0) lines.push(`... ${omitted} more file(s) not shown (use list_dir / grep_search)`);
  return lines.join('\n');
}
