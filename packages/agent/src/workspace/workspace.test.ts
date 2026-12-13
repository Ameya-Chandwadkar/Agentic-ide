import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { type TempWorkspace, createTempWorkspace } from '../testing/temp-workspace.js';
import { PathSafetyError } from './workspace.js';

let t: TempWorkspace;
afterEach(async () => t?.cleanup());

/** Creates a symlink, or returns false where the OS doesn't allow it (Windows without dev mode). */
async function trySymlink(
  target: string,
  at: string,
  type?: 'file' | 'dir' | 'junction',
): Promise<boolean> {
  try {
    await symlink(target, at, type);
    return true;
  } catch (err) {
    if (typeof err === 'object' && err !== null && 'code' in err && err.code === 'EPERM')
      return false;
    throw err;
  }
}

describe('Workspace.resolve', () => {
  it('resolves relative and in-workspace absolute paths', async () => {
    t = await createTempWorkspace({ 'src/a.ts': 'x' });
    expect(await t.ws.resolve('src/a.ts')).toEqual({ abs: t.file('src/a.ts'), rel: 'src/a.ts' });
    expect((await t.ws.resolve(t.file('src/a.ts'))).rel).toBe('src/a.ts');
    expect((await t.ws.resolve('./src/../src/new.ts')).rel).toBe('src/new.ts');
    expect((await t.ws.resolve('.')).rel).toBe('.');
  });

  it('rejects paths that leave the workspace lexically', async () => {
    t = await createTempWorkspace();
    await expect(t.ws.resolve('../outside.txt')).rejects.toThrow(PathSafetyError);
    await expect(t.ws.resolve('src/../../x')).rejects.toThrow(/outside the workspace/);
    await expect(t.ws.resolve(path.join(t.base, 'secret.txt'))).rejects.toThrow(PathSafetyError);
    await expect(
      t.ws.resolve(process.platform === 'win32' ? 'C:\\Windows\\win.ini' : '/etc/passwd'),
    ).rejects.toThrow(PathSafetyError);
  });

  it('rejects empty paths and NUL bytes', async () => {
    t = await createTempWorkspace();
    await expect(t.ws.resolve('  ')).rejects.toThrow(/empty/);
    await expect(t.ws.resolve('a\0b')).rejects.toThrow(/NUL/);
  });

  it('rejects a directory symlink/junction that escapes the workspace', async () => {
    t = await createTempWorkspace();
    const outside = path.join(t.base, 'outside');
    await mkdir(outside);
    await writeFile(path.join(outside, 'secret.txt'), 'top secret');
    // Junctions need no privileges on Windows; elsewhere this is a normal dir symlink.
    const ok = await trySymlink(
      outside,
      t.file('escape'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    expect(ok).toBe(true);

    await expect(t.ws.resolve('escape/secret.txt')).rejects.toThrow(/via a symbolic link/);
    // ...including files that don't exist yet (a write target).
    await expect(t.ws.resolve('escape/new-file.txt')).rejects.toThrow(/via a symbolic link/);
    await expect(t.ws.resolve('escape')).rejects.toThrow(/via a symbolic link/);
  });

  it('allows symlinks that stay inside the workspace', async () => {
    t = await createTempWorkspace({ 'real/a.txt': 'a' });
    const ok = await trySymlink(
      t.file('real'),
      t.file('alias'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    expect(ok).toBe(true);
    expect((await t.ws.resolve('alias/a.txt')).rel).toBe('alias/a.txt');
  });

  it('rejects a file symlink and a dangling symlink pointing outside', async () => {
    t = await createTempWorkspace();
    const target = path.join(t.base, 'outside.txt');
    await writeFile(target, 'x');
    if (!(await trySymlink(target, t.file('link.txt'), 'file'))) return; // no symlink privilege
    await expect(t.ws.resolve('link.txt')).rejects.toThrow(/via a symbolic link/);

    await trySymlink(path.join(t.base, 'does-not-exist.txt'), t.file('dangling.txt'), 'file');
    await expect(t.ws.resolve('dangling.txt')).rejects.toThrow(/via a symbolic link/);
  });
});
