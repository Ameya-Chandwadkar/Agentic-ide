import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { FileContent, FsEntry } from '@localpilot/protocol';
import { IgnoreMatcher } from '../workspace/ignore.js';
import { atomicWrite, decodeText, encodeText, isProbablyBinary } from '../workspace/text-file.js';
import { type Workspace } from '../workspace/workspace.js';

export class FsError extends Error {
  constructor(
    readonly code: 'not_found' | 'conflict' | 'binary' | 'too_large' | 'exists' | 'invalid',
    message: string,
  ) {
    super(message);
    this.name = 'FsError';
  }
}

const MAX_EDITOR_BYTES = 5 * 1024 * 1024;

/** File operations for the IDE's explorer and editor. Everything is confined to the workspace. */
export class FsService {
  private readonly ignore: IgnoreMatcher;

  constructor(
    private readonly workspace: Workspace,
    extraIgnores: readonly string[] = [],
  ) {
    this.ignore = new IgnoreMatcher(workspace.root, extraIgnores);
  }

  /** Lazy tree: lists one directory, folders first. Ignored folders (node_modules, .git…) are hidden. */
  async list(rel: string): Promise<{ path: string; entries: FsEntry[] }> {
    const dir = await this.workspace.resolve(rel === '' ? '.' : rel);
    let names;
    try {
      names = await readdir(dir.abs, { withFileTypes: true });
    } catch (err) {
      throw new FsError('not_found', `Cannot list "${rel}": ${(err as Error).message}`);
    }
    const entries: FsEntry[] = [];
    for (const d of names) {
      if (d.name.endsWith('.lp-tmp')) continue;
      const childRel = dir.rel === '.' ? d.name : `${dir.rel}/${d.name}`;
      const isDir = d.isDirectory();
      if (!isDir && !d.isFile()) continue;
      if (await this.ignore.isIgnored(childRel, isDir)) continue;
      entries.push({ name: d.name, path: childRel, kind: isDir ? 'dir' : 'file' });
    }
    entries.sort((a, b) =>
      a.kind === b.kind
        ? a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
        : a.kind === 'dir'
          ? -1
          : 1,
    );
    return { path: dir.rel, entries };
  }

  async read(rel: string): Promise<FileContent> {
    const file = await this.workspace.resolve(rel);
    let info;
    try {
      info = await stat(file.abs);
    } catch {
      throw new FsError('not_found', `${rel} does not exist.`);
    }
    if (!info.isFile()) throw new FsError('invalid', `${rel} is not a file.`);
    if (info.size > MAX_EDITOR_BYTES) {
      throw new FsError(
        'too_large',
        `${rel} is ${Math.round(info.size / 1024 / 1024)} MB; too large to open.`,
      );
    }
    const buf = await readFile(file.abs);
    if (isProbablyBinary(buf)) throw new FsError('binary', `${rel} looks like a binary file.`);
    const decoded = decodeText(buf.toString('utf8'));
    return {
      path: file.rel,
      // Editors work with LF; the original line ending is restored on save.
      content: decoded.eol === '\r\n' ? decoded.text.replace(/\r\n/g, '\n') : decoded.text,
      eol: decoded.eol === '\r\n' ? 'crlf' : 'lf',
      bom: decoded.bom,
      mtimeMs: info.mtimeMs,
      truncated: false,
    };
  }

  /** Saves editor content, keeping the file's BOM and line endings. Refuses if it changed on disk since `expectedMtimeMs`. */
  async write(
    rel: string,
    content: string,
    expectedMtimeMs?: number,
  ): Promise<{ path: string; mtimeMs: number }> {
    const file = await this.workspace.resolve(rel);
    let like: { bom: boolean; eol: '\n' | '\r\n' } = { bom: false, eol: '\n' };
    try {
      const info = await stat(file.abs);
      if (!info.isFile()) throw new FsError('invalid', `${rel} is not a file.`);
      if (expectedMtimeMs !== undefined && Math.abs(info.mtimeMs - expectedMtimeMs) > 1) {
        throw new FsError(
          'conflict',
          `${rel} changed on disk since you opened it. Reload it or save under another name.`,
        );
      }
      const existing = decodeText(await readFile(file.abs, 'utf8'));
      like = { bom: existing.bom, eol: existing.eol };
    } catch (err) {
      if (err instanceof FsError) throw err;
      // A new file: LF, no BOM.
    }
    await atomicWrite(file.abs, encodeText(content.replace(/\r\n/g, '\n'), like));
    return { path: file.rel, mtimeMs: (await stat(file.abs)).mtimeMs };
  }

  async create(rel: string, kind: 'file' | 'dir'): Promise<string> {
    const target = await this.workspace.resolve(rel);
    if (await exists(target.abs)) throw new FsError('exists', `${rel} already exists.`);
    if (kind === 'dir') await mkdir(target.abs, { recursive: true });
    else {
      await mkdir(path.dirname(target.abs), { recursive: true });
      await writeFile(target.abs, '', { flag: 'wx' });
    }
    return target.rel;
  }

  async rename(from: string, to: string): Promise<string> {
    const a = await this.workspace.resolve(from);
    const b = await this.workspace.resolve(to);
    if (a.rel === '.') throw new FsError('invalid', 'The workspace root cannot be renamed.');
    if (!(await exists(a.abs))) throw new FsError('not_found', `${from} does not exist.`);
    if (await exists(b.abs)) throw new FsError('exists', `${to} already exists.`);
    await mkdir(path.dirname(b.abs), { recursive: true });
    await rename(a.abs, b.abs);
    return b.rel;
  }

  async delete(rel: string): Promise<void> {
    const target = await this.workspace.resolve(rel);
    if (target.rel === '.') throw new FsError('invalid', 'The workspace root cannot be deleted.');
    if (target.rel === '.git' || target.rel.startsWith('.git/')) {
      throw new FsError('invalid', 'Refusing to delete repository metadata from the IDE.');
    }
    if (!(await exists(target.abs))) throw new FsError('not_found', `${rel} does not exist.`);
    await rm(target.abs, { recursive: true, force: true });
  }
}

async function exists(abs: string): Promise<boolean> {
  try {
    await stat(abs);
    return true;
  } catch {
    return false;
  }
}
