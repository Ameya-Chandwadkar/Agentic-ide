import { lstat, readlink, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

/** Raised when a tool path would leave the workspace. The message is shown to the model. */
export class PathSafetyError extends Error {
  override readonly name = 'PathSafetyError';
}

export interface ResolvedPath {
  /** Absolute path inside the workspace (lexical; symlinks not expanded). */
  abs: string;
  /** Workspace-relative path with `/` separators; `.` for the root. */
  rel: string;
}

/** True when `target` is `root` or below it. Case-insensitive on Windows via `path.relative`. */
export function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  if (rel === '') return true;
  if (path.isAbsolute(rel)) return false; // different drive on Windows
  return rel !== '..' && !rel.startsWith(`..${path.sep}`);
}

export function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

function isErrno(err: unknown, ...codes: string[]): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    typeof err.code === 'string' &&
    codes.includes(err.code)
  );
}

/**
 * Real path of `p`, following symlinks/junctions for every component that exists. Components that
 * don't exist yet (a file about to be created) are appended to the real path of their parent.
 * Dangling symlinks are followed to their target so they can't be used to escape either.
 */
async function realpathOfPossiblyMissing(p: string, depth = 0): Promise<string> {
  if (depth > 32) throw new PathSafetyError(`Too many symbolic links resolving "${p}".`);
  try {
    return await realpath(p);
  } catch (err) {
    if (!isErrno(err, 'ENOENT', 'ENOTDIR')) throw err;
  }
  try {
    const info = await lstat(p);
    if (info.isSymbolicLink()) {
      const target = path.resolve(path.dirname(p), await readlink(p));
      return realpathOfPossiblyMissing(target, depth + 1);
    }
  } catch (err) {
    if (!isErrno(err, 'ENOENT', 'ENOTDIR')) throw err;
  }
  const parent = path.dirname(p);
  if (parent === p) return p;
  return path.join(await realpathOfPossiblyMissing(parent, depth + 1), path.basename(p));
}

/** The folder the agent works in. Every tool path goes through {@link Workspace.resolve}. */
export class Workspace {
  private constructor(readonly root: string) {}

  static async open(root: string): Promise<Workspace> {
    const real = await realpath(path.resolve(root));
    if (!(await stat(real)).isDirectory()) throw new Error(`Workspace is not a directory: ${root}`);
    return new Workspace(real);
  }

  /**
   * Resolves a model-supplied path (relative to the root, or absolute inside it) and verifies it
   * stays inside the workspace both lexically and after following symlinks.
   */
  async resolve(input: string): Promise<ResolvedPath> {
    if (input.includes('\0')) throw new PathSafetyError('Path contains a NUL byte.');
    const trimmed = input.trim();
    if (trimmed === '') throw new PathSafetyError('Path is empty.');

    const abs = path.resolve(this.root, trimmed);
    if (!isInside(this.root, abs)) {
      throw new PathSafetyError(
        `Path "${input}" is outside the workspace. Use a path relative to the workspace root.`,
      );
    }
    const real = await realpathOfPossiblyMissing(abs);
    if (!isInside(this.root, real)) {
      throw new PathSafetyError(
        `Path "${input}" resolves outside the workspace via a symbolic link.`,
      );
    }
    return { abs, rel: this.relative(abs) };
  }

  relative(abs: string): string {
    return toPosix(path.relative(this.root, abs)) || '.';
  }
}
