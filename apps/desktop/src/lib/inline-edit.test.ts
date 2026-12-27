import { describe, expect, it } from 'vitest';
import { splitAroundSelection } from './inline-edit.js';

describe('splitAroundSelection', () => {
  it('returns the selection with text on both sides', () => {
    expect(splitAroundSelection('abcdef', 2, 4)).toEqual({
      selection: 'cd',
      before: 'ab',
      after: 'ef',
    });
  });
  it('allows an empty selection (pure insertion) and caps the context', () => {
    const big = 'x'.repeat(50_000);
    const r = splitAroundSelection(big, 25_000, 25_000);
    expect(r.selection).toBe('');
    expect(r.before).toHaveLength(20_000);
    expect(r.after).toHaveLength(20_000);
  });
});
