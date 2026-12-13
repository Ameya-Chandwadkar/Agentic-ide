import { describe, expect, it } from 'vitest';
import { applyEditBlocks, similarity } from './edit-match.js';

const file = [
  'export function parse(input: string) {',
  '  const value = JSON.parse(input);',
  '  return value;',
  '}',
  '',
  'export function format(value: unknown) {',
  '  return JSON.stringify(value);',
  '}',
  '',
].join('\n');

describe('applyEditBlocks', () => {
  it('applies an exact match', () => {
    const r = applyEditBlocks(file, [
      { search: '  return value;', replace: '  return value ?? null;' },
    ]);
    expect(r).toMatchObject({ ok: true, applied: [{ block: 1, strategy: 'exact', startLine: 3 }] });
    expect(r.ok && r.content).toContain('return value ?? null;');
  });

  it('rejects an ambiguous exact match and reports every location', () => {
    const r = applyEditBlocks(file, [{ search: '}\n', replace: '};\n' }]);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toMatch(/Block 1: search text matches 2 locations \(lines 4, 8\)/);
    expect(!r.ok && r.error).toMatch(/more surrounding lines/);
  });

  it('matches despite indentation and spacing differences, re-indenting the replacement', () => {
    const search = 'const value =   JSON.parse(input);\nreturn value;';
    const replace =
      'const value = JSON.parse(input);\nif (value === undefined) throw new Error("x");\nreturn value;';
    const r = applyEditBlocks(file, [{ search, replace }]);
    expect(r).toMatchObject({ ok: true, applied: [{ strategy: 'whitespace', startLine: 2 }] });
    expect(r.ok && r.content.split('\n').slice(1, 4)).toEqual([
      '  const value = JSON.parse(input);',
      '  if (value === undefined) throw new Error("x");',
      '  return value;',
    ]);
  });

  it('keeps relative indentation when re-indenting from a differently indented search', () => {
    const src = 'class A {\n    run() {\n        go();\n    }\n}\n';
    const r = applyEditBlocks(src, [
      {
        search: '  run() {\n      go();\n  }',
        replace: '  run() {\n    if (ok) {\n      go();\n    }\n  }',
      },
    ]);
    expect(r.ok && r.content).toBe(
      'class A {\n    run() {\n      if (ok) {\n        go();\n      }\n    }\n}\n',
    );
  });

  it('rejects an ambiguous whitespace-normalised match', () => {
    const src = 'a\n  x = 1\nb\n    x  =  1\n';
    const r = applyEditBlocks(src, [{ search: 'x = 1 ', replace: 'x = 2' }]);
    expect(!r.ok && r.error).toMatch(/matches 2 locations \(lines 2, 4\)/);
  });

  it('strips read_file line-number prefixes copied into the search', () => {
    const r = applyEditBlocks(file, [
      {
        search: '2 |   const value = JSON.parse(input);\n3 |   return value;',
        replace: '  return JSON.parse(input);',
      },
    ]);
    expect(r).toMatchObject({ ok: true, applied: [{ strategy: 'line_numbers' }] });
    expect(r.ok && r.content).toContain(
      'export function parse(input: string) {\n  return JSON.parse(input);\n}',
    );
  });

  it('returns the closest match when the search text is not found', () => {
    const r = applyEditBlocks(file, [
      { search: '  const valu = JSON.parse(inptu);', replace: 'x' },
    ]);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toMatch(/search text not found/);
      expect(r.error).toMatch(/Closest match \(lines 2-2, \d+% similar\)/);
      expect(r.error).toContain('2 |   const value = JSON.parse(input);');
    }
  });

  it('says so when nothing is similar', () => {
    const r = applyEditBlocks(file, [{ search: 'zzzzqqqq wwww', replace: 'x' }]);
    expect(!r.ok && r.error).toMatch(/No similar text/);
  });

  it('applies blocks in sequence and is all-or-nothing', () => {
    const good = { search: 'return value;', replace: 'return value as unknown;' };
    const r1 = applyEditBlocks(file, [
      good,
      { search: 'JSON.stringify(value)', replace: 'String(value)' },
    ]);
    expect(r1.ok && r1.applied.map((a) => a.block)).toEqual([1, 2]);

    const r2 = applyEditBlocks(file, [good, { search: 'does not exist anywhere', replace: '' }]);
    expect(r2.ok).toBe(false);
    expect(!r2.ok && r2.error).toMatch(/^Block 2:/);
  });

  it('can delete lines and rejects empty or no-op blocks', () => {
    const del = applyEditBlocks(file, [
      { search: '  const value = JSON.parse(input);\n', replace: '' },
    ]);
    expect(del.ok && del.content).not.toContain('JSON.parse');
    expect(applyEditBlocks(file, [{ search: '  ', replace: 'x' }])).toMatchObject({
      ok: false,
      error: expect.stringMatching(/search is empty/),
    });
    expect(
      applyEditBlocks(file, [{ search: 'return value;', replace: 'return value;' }]),
    ).toMatchObject({
      ok: false,
      error: expect.stringMatching(/identical/),
    });
  });

  it('normalises CRLF in blocks', () => {
    const r = applyEditBlocks(file, [
      { search: '  return value;\r\n}', replace: '  return 1;\r\n}' },
    ]);
    expect(r.ok && r.content).toContain('  return 1;\n}');
  });
});

describe('similarity', () => {
  it('scores identical 1 and unrelated low', () => {
    expect(similarity('const x = 1', 'const x = 1')).toBe(1);
    expect(similarity('const value', 'const valu')).toBeGreaterThan(0.8);
    expect(similarity('abc', 'xyz')).toBe(0);
  });
});
