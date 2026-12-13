import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { type TempWorkspace, createTempWorkspace } from '../testing/temp-workspace.js';
import { ChangeSet, FileConflictError } from './change-set.js';

let t: TempWorkspace;
afterEach(async () => t?.cleanup());

const read = (abs: string) => readFile(abs, 'utf8');

describe('ChangeSet', () => {
  it('applies atomically and tracks reviewable changes; reject restores the original', async () => {
    t = await createTempWorkspace({ 'a.txt': 'one\n' });
    const cs = new ChangeSet();
    const abs = t.file('a.txt');
    await cs.apply(
      { relPath: 'a.txt', absPath: abs, before: 'one\n', after: 'two\n' },
      { review: true, source: 'edit_diff' },
    );
    await cs.apply(
      { relPath: 'a.txt', absPath: abs, before: 'two\n', after: 'three\n' },
      { review: true, source: 'edit_diff' },
    );
    expect(await read(abs)).toBe('three\n');
    expect(cs.pending()).toEqual([
      { relPath: 'a.txt', absPath: abs, original: 'one\n', current: 'three\n' },
    ]);
    expect(cs.pendingDiff('a.txt')).toContain('-one');

    await cs.reject('a.txt');
    expect(await read(abs)).toBe('one\n');
    expect(cs.pending()).toEqual([]);
  });

  it('rejecting a created file deletes it; accepting keeps it', async () => {
    t = await createTempWorkspace();
    const cs = new ChangeSet();
    await cs.apply(
      { relPath: 'n/new.ts', absPath: t.file('n/new.ts'), before: null, after: 'x' },
      { review: true, source: 'write_file' },
    );
    await cs.apply(
      { relPath: 'keep.ts', absPath: t.file('keep.ts'), before: null, after: 'y' },
      { review: true, source: 'write_file' },
    );
    expect(existsSync(t.file('n/new.ts'))).toBe(true);
    await cs.reject('n/new.ts');
    expect(existsSync(t.file('n/new.ts'))).toBe(false);
    expect(cs.accept('keep.ts')).toBe(true);
    expect(cs.pending()).toEqual([]);
    expect(await read(t.file('keep.ts'))).toBe('y');
  });

  it('undo walks back history, including restoring the review state', async () => {
    t = await createTempWorkspace({ 'a.txt': 'v1' });
    const cs = new ChangeSet();
    const abs = t.file('a.txt');
    await cs.apply(
      { relPath: 'a.txt', absPath: abs, before: 'v1', after: 'v2' },
      { review: true, source: 't' },
    );
    await cs.reject('a.txt');
    expect(await read(abs)).toBe('v1');

    await cs.undo(); // undo the reject
    expect(await read(abs)).toBe('v2');
    expect(cs.pending()).toHaveLength(1);

    await cs.undo(); // undo the edit
    expect(await read(abs)).toBe('v1');
    expect(cs.pending()).toEqual([]);
    expect(await cs.undo()).toBeUndefined();
  });

  it('refuses to clobber files changed on disk', async () => {
    t = await createTempWorkspace({ 'a.txt': 'v1' });
    const cs = new ChangeSet();
    const abs = t.file('a.txt');
    await expect(
      cs.apply(
        { relPath: 'a.txt', absPath: abs, before: 'stale', after: 'v2' },
        { review: false, source: 't' },
      ),
    ).rejects.toThrow(FileConflictError);

    await cs.apply(
      { relPath: 'a.txt', absPath: abs, before: 'v1', after: 'v2' },
      { review: true, source: 't' },
    );
    await writeFile(abs, 'user edit');
    await expect(cs.undo()).rejects.toThrow(/undo refused/);
    await expect(cs.reject('a.txt')).rejects.toThrow(/modified outside the agent/);
    expect(await read(abs)).toBe('user edit');
  });

  it('drops review entries whose content returns to the original', async () => {
    t = await createTempWorkspace({ 'a.txt': 'v1' });
    const cs = new ChangeSet();
    const abs = t.file('a.txt');
    await cs.apply(
      { relPath: 'a.txt', absPath: abs, before: 'v1', after: 'v2' },
      { review: true, source: 't' },
    );
    await cs.apply(
      { relPath: 'a.txt', absPath: abs, before: 'v2', after: 'v1' },
      { review: true, source: 't' },
    );
    expect(cs.pending()).toEqual([]);
  });
});
