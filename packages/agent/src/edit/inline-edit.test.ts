import { describe, expect, it } from 'vitest';
import { FakeLlmClient } from '../testing/fake-llm.js';
import { buildInlineEditMessages, cleanReplacement, runInlineEdit } from './inline-edit.js';

describe('cleanReplacement', () => {
  it('unwraps fences, also inside explanatory text', () => {
    expect(cleanReplacement('```ts\nconst a = 1;\n```', 'x')).toBe('const a = 1;');
    expect(cleanReplacement('Here you go:\n```js\nreturn a + b;\n```\nHope it helps.', 'x')).toBe(
      'return a + b;',
    );
    expect(cleanReplacement('```\nunterminated', 'x')).toBe('unterminated');
  });
  it("keeps the selection's trailing newline and drops thinking blocks and echoed sentinels", () => {
    expect(cleanReplacement('<think>hmm</think>\nfoo()\n\n', 'bar()\n')).toBe('foo()\n');
    expect(cleanReplacement('foo()\n', 'bar()')).toBe('foo()');
    expect(cleanReplacement('<<<SELECTION\nfoo()\nSELECTION>>>', 'x')).toBe('foo()');
  });
  it('preserves indentation and inner blank lines', () => {
    expect(cleanReplacement('  if (x) {\n\n    y();\n  }\n', '  z\n')).toBe(
      '  if (x) {\n\n    y();\n  }\n',
    );
  });
});

describe('runInlineEdit', () => {
  const input = {
    path: 'a.ts',
    instruction: 'make it async',
    selection: 'function f() {}',
    before: 'a\nb',
    after: 'c',
  };

  it('sends only nearby context and the instruction, and returns cleaned code', async () => {
    const client = new FakeLlmClient(['```ts\nasync function f() {}\n```']);
    const out = await runInlineEdit({ client, model: 'm', numCtx: 4096, input });
    expect(out).toBe('async function f() {}');
    const user = client.requests[0]?.messages.at(-1)?.content ?? '';
    expect(user).toContain('File: a.ts');
    expect(user).toContain('Instruction: make it async');
    expect(user).toContain('function f() {}');
    expect(client.requests[0]?.messages[0]?.role).toBe('system');
  });

  it('limits the context it sends', () => {
    const before = Array.from({ length: 200 }, (_, i) => `b${i}`).join('\n');
    const after = Array.from({ length: 200 }, (_, i) => `a${i}`).join('\n');
    const text = buildInlineEditMessages({ ...input, before, after })[1]?.content ?? '';
    expect(text).toContain('b199');
    expect(text).not.toContain('b100\n');
    expect(text).toContain('a0');
    expect(text).not.toContain('a50\n');
  });

  it('fails clearly on an empty reply', async () => {
    const client = new FakeLlmClient(['```\n```']);
    await expect(runInlineEdit({ client, model: 'm', numCtx: 4096, input })).rejects.toThrow(
      /no code/,
    );
  });
});
