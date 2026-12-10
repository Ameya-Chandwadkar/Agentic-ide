import { describe, expect, it } from 'vitest';
import {
  extractFirstJsonObject,
  parseJsonLenient,
  removeTrailingCommas,
  stripCodeFences,
} from './json-repair.js';

describe('parseJsonLenient', () => {
  it('parses valid JSON with no repairs', () => {
    expect(parseJsonLenient(' {"a":1} ')).toEqual({ ok: true, value: { a: 1 }, steps: [] });
  });

  it('strips markdown code fences', () => {
    expect(parseJsonLenient('```json\n{"a": 1}\n```')).toEqual({
      ok: true,
      value: { a: 1 },
      steps: ['strip_code_fences'],
    });
  });

  it('extracts the first balanced object from surrounding prose', () => {
    const r = parseJsonLenient(
      'Sure! Here is the action: {"a": {"b": "}"}} hope that helps {"c":2}',
    );
    expect(r).toEqual({ ok: true, value: { a: { b: '}' } }, steps: ['extract_json_object'] });
  });

  it('removes trailing commas', () => {
    expect(parseJsonLenient('{"a": [1, 2,], "b": "x,}",}')).toEqual({
      ok: true,
      value: { a: [1, 2], b: 'x,}' },
      steps: ['remove_trailing_commas'],
    });
  });

  it('combines repairs in order', () => {
    const r = parseJsonLenient(
      'Here:\n```\nI think {"thought": "t", "action": {"final": "done",},}\n```',
    );
    expect(r).toEqual({
      ok: true,
      value: { thought: 't', action: { final: 'done' } },
      steps: ['strip_code_fences', 'extract_json_object', 'remove_trailing_commas'],
    });
  });

  it('reports unrepairable JSON', () => {
    const r = parseJsonLenient('{"a": ');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/^Invalid JSON/);
  });
});

describe('helpers', () => {
  it('stripCodeFences handles an unterminated fence', () => {
    expect(stripCodeFences('```json\n{"a":1}')).toBe('{"a":1}');
  });

  it('extractFirstJsonObject ignores escaped quotes inside strings', () => {
    expect(extractFirstJsonObject('x {"a":"q\\"}"} y')).toBe('{"a":"q\\"}"}');
    expect(extractFirstJsonObject('no object')).toBeUndefined();
    expect(extractFirstJsonObject('{"unterminated": 1')).toBeUndefined();
  });

  it('removeTrailingCommas leaves commas inside strings alone', () => {
    expect(removeTrailingCommas('{"s": ", }"}')).toBe('{"s": ", }"}');
  });
});
