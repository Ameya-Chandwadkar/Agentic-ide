import { afterEach, describe, expect, it } from 'vitest';
import { resolveToolConfig } from '../config.js';
import { type TempWorkspace, createTempWorkspace } from '../testing/temp-workspace.js';
import { findSymbolTool, matchRank } from './find-symbol.js';

let t: TempWorkspace;
afterEach(async () => t?.cleanup());

const run = async (args: Record<string, unknown>) => {
  const prepared = await findSymbolTool.prepare(args, {
    workspace: t.ws,
    config: resolveToolConfig(),
  });
  if (!prepared.ok) throw new Error(prepared.result.output);
  return prepared.run();
};

const FILES = {
  'src/calc.ts':
    'export function add(a: number, b: number) {\n  return a + b;\n}\nexport class Calculator {\n  total = 0;\n  async addAll(xs: number[]): Promise<number> {\n    return xs.length;\n  }\n  private reset() {\n    this.total = 0;\n  }\n}\n',
  'src/util.py':
    'def add_numbers(a, b):\n    return a + b\n\nclass Adder:\n    def add(self, x):\n        return x\n',
  'node_modules/x/index.js': 'export function add() {}\n',
  'README.md': '# add\n',
};

describe('find_symbol', () => {
  it('finds definitions with line numbers, best match first, skipping ignored folders', async () => {
    t = await createTempWorkspace(FILES);
    const r = await run({ name: 'add' });
    expect(r.ok).toBe(true);
    const lines = r.output.split('\n').filter((l) => l.includes(':'));
    expect(lines[1]).toContain('src/calc.ts:1  export function add');
    expect(r.output).toContain('src/util.py:5');
    expect(r.output).toContain('src/calc.ts:6');
    expect(r.output).not.toContain('node_modules');
  });

  it('finds class methods and supports exact and scoped searches', async () => {
    t = await createTempWorkspace(FILES);
    expect((await run({ name: 'reset' })).output).toContain('src/calc.ts:9');
    const exact = await run({ name: 'add', exact: true });
    expect(exact.output).toContain('src/calc.ts:1');
    expect(exact.output).not.toContain('addAll');
    expect(exact.output).not.toContain('add_numbers');
    const scoped = await run({ name: 'add', path: 'src/util.py' });
    expect(scoped.output).not.toContain('calc.ts');
  });

  it('says so, helpfully, when nothing matches', async () => {
    t = await createTempWorkspace(FILES);
    const r = await run({ name: 'doesNotExist' });
    expect(r).toMatchObject({ ok: true, data: { matches: 0 } });
    expect(r.output).toMatch(/grep_search/);
  });
});

describe('matchRank', () => {
  it('orders exact, case-insensitive, prefix, substring', () => {
    expect([
      matchRank('add', 'add'),
      matchRank('Add', 'add'),
      matchRank('addAll', 'add'),
      matchRank('readd', 'add'),
      matchRank('x', 'add'),
    ]).toEqual([0, 1, 2, 3, -1]);
  });
});
