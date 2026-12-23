import type { FileContent } from '@localpilot/protocol';
import { describe, expect, it } from 'vitest';
import {
  type Tab,
  isDirty,
  nextActive,
  renameTabs,
  tabFromFile,
  upsertTab,
  withDiskContent,
} from './tabs.js';

const file = (content: string, mtimeMs = 1): FileContent => ({
  path: 'a.ts',
  content,
  eol: 'lf',
  bom: false,
  mtimeMs,
  truncated: false,
});

describe('tabs', () => {
  it('starts clean and becomes dirty when edited', () => {
    const t = tabFromFile(file('one'));
    expect(isDirty(t)).toBe(false);
    expect(isDirty({ ...t, content: 'two' })).toBe(true);
  });

  it('reloads a clean tab silently after an external change', () => {
    const t = tabFromFile(file('one', 1));
    const next = withDiskContent(t, file('changed', 2));
    expect(next).toMatchObject({
      content: 'changed',
      saved: 'changed',
      mtimeMs: 2,
      externalChange: false,
    });
  });

  it('flags a dirty tab instead of overwriting the user edits', () => {
    const t: Tab = { ...tabFromFile(file('one', 1)), content: 'my edit' };
    const next = withDiskContent(t, file('changed', 2));
    expect(next.content).toBe('my edit');
    expect(next.externalChange).toBe(true);
  });

  it('does nothing when the disk matches what the tab already has (own saves)', () => {
    const t = tabFromFile(file('same', 5));
    expect(withDiskContent(t, file('same', 5))).toBe(t);
  });

  it('treats edits that equal the new disk content as saved', () => {
    const t: Tab = { ...tabFromFile(file('one', 1)), content: 'both' };
    expect(withDiskContent(t, file('both', 3))).toMatchObject({
      saved: 'both',
      externalChange: false,
      mtimeMs: 3,
    });
  });

  it('upserts and picks the neighbour when closing the active tab', () => {
    const a = tabFromFile({ ...file('a'), path: 'a' });
    const b = tabFromFile({ ...file('b'), path: 'b' });
    const c = tabFromFile({ ...file('c'), path: 'c' });
    expect(upsertTab([a, b], { ...b, content: 'x' }).map((t) => t.content)).toEqual(['a', 'x']);
    expect(upsertTab([a], b).map((t) => t.path)).toEqual(['a', 'b']);
    expect(nextActive([a, b, c], 'b', 'b')).toBe('c');
    expect(nextActive([a, b, c], 'c', 'c')).toBe('b');
    expect(nextActive([a], 'a', 'a')).toBeUndefined();
    expect(nextActive([a, b], 'a', 'b')).toBe('b');
  });

  it('retargets tabs when a folder is renamed', () => {
    const t = (path: string) => tabFromFile({ ...file(''), path });
    const out = renameTabs([t('src/a.ts'), t('src/deep/b.ts'), t('srcs/c.ts')], 'src', 'lib');
    expect(out.map((x) => x.path)).toEqual(['lib/a.ts', 'lib/deep/b.ts', 'srcs/c.ts']);
  });
});
