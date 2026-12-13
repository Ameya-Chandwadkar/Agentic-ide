import { readFile } from 'node:fs/promises';
import path from 'node:path';
import ignore, { type Ignore } from 'ignore';

/** Always hidden from listings and search, in addition to `.gitignore`. */
export const DEFAULT_IGNORES: readonly string[] = [
  '.git/',
  'node_modules/',
  '.localpilot/',
  'dist/',
  'build/',
  'target/',
  'coverage/',
  '.next/',
  '.turbo/',
  '__pycache__/',
  '.venv/',
  'venv/',
  '*.pyc',
  '.DS_Store',
  'Thumbs.db',
  '*.lp-tmp',
];

/**
 * gitignore-aware matcher. Loads `.gitignore` files lazily for each directory and applies each
 * one to paths relative to the directory that contains it.
 */
export class IgnoreMatcher {
  private readonly base: Ignore;
  private readonly perDir = new Map<string, Promise<Ignore | null>>();

  constructor(
    private readonly root: string,
    extraPatterns: readonly string[] = [],
  ) {
    this.base = ignore().add([...DEFAULT_IGNORES, ...extraPatterns]);
  }

  /** `rel` is workspace-relative with `/` separators. */
  async isIgnored(rel: string, isDir: boolean): Promise<boolean> {
    if (rel === '.' || rel === '') return false;
    const suffix = isDir ? '/' : '';
    if (this.base.ignores(rel + suffix)) return true;
    const parts = rel.split('/');
    for (let i = 0; i < parts.length; i++) {
      const matcher = await this.load(parts.slice(0, i).join('/'));
      if (matcher?.ignores(parts.slice(i).join('/') + suffix)) return true;
    }
    return false;
  }

  private load(dirRel: string): Promise<Ignore | null> {
    let cached = this.perDir.get(dirRel);
    if (!cached) {
      cached = readFile(path.join(this.root, dirRel, '.gitignore'), 'utf8').then(
        (text) => ignore().add(text),
        () => null,
      );
      this.perDir.set(dirRel, cached);
    }
    return cached;
  }
}
