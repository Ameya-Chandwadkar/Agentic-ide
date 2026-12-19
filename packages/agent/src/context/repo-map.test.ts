import { afterEach, describe, expect, it } from 'vitest';
import { type TempWorkspace, createTempWorkspace } from '../testing/temp-workspace.js';
import { buildRepoMap, extractSymbols } from './repo-map.js';

let t: TempWorkspace;
afterEach(async () => t?.cleanup());

describe('extractSymbols', () => {
  it('finds TypeScript declarations and skips comments', () => {
    const src = [
      '// function commented() {}',
      '/* class Hidden {',
      ' class AlsoHidden */',
      'export interface Options { a: number }',
      'export type Mode = "a" | "b";',
      'export async function load(path: string): Promise<void> {',
      '}',
      'export const add = (a: number, b: number) => a + b;',
      'export class Store {',
      '  async save(x: string) {}',
      '}',
      'const notExtracted = 5;',
    ].join('\n');
    expect(extractSymbols('a.ts', src)).toEqual([
      'export interface Options',
      'export type Mode = "a" | "b";',
      'export async function load(path: string): Promise<void>',
      'export const add = (a: number, b: number) => a + b;',
      'export class Store',
    ]);
  });

  it('handles Python, Rust and Go', () => {
    expect(
      extractSymbols(
        'a.py',
        'import os\nclass A:\n    def m(self):\n        pass\ndef f(x):\n    return x',
      ),
    ).toEqual(['class A', '  def m(self)', 'def f(x)']);
    expect(
      extractSymbols(
        'a.rs',
        'pub struct P;\nimpl P {\n    pub fn new() -> P { P }\n}\nfn main() {}',
      ),
    ).toEqual(['pub struct P;', 'impl P', '  pub fn new() -> P', 'fn main()']);
    expect(
      extractSymbols('a.go', 'package x\nfunc (s *S) Run() error {\n}\ntype S struct {\n}'),
    ).toEqual(['func (s *S) Run() error', 'type S struct']);
  });

  it('returns nothing for unknown file types', () => {
    expect(extractSymbols('a.txt', 'function x() {}')).toEqual([]);
  });
});

describe('buildRepoMap', () => {
  it('lists files in tree order with their declarations, honouring ignores', async () => {
    t = await createTempWorkspace({
      '.gitignore': 'secret.ts\n',
      'src/a.ts': 'export function a() {}\n',
      'src/lib/b.ts': 'export class B {}\n',
      'secret.ts': 'export function hidden() {}',
      'node_modules/x/index.js': 'function nope() {}',
      'README.md': '# hi',
    });
    const map = await buildRepoMap(t.ws, t.ctx.config);
    expect(map).toBe(
      [
        '.gitignore',
        'README.md',
        'src/a.ts',
        '  export function a()',
        'src/lib/b.ts',
        '  export class B',
      ].join('\n'),
    );
  });

  it('stays within the budget, degrading to bare file names', async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 60; i++) {
      files[`src/mod${String(i).padStart(2, '0')}.ts`] =
        `export function fn${i}() {}\nexport class C${i} {}\n`;
    }
    t = await createTempWorkspace(files);
    const map = await buildRepoMap(t.ws, t.ctx.config, { maxChars: 600 });
    expect(map.length).toBeLessThanOrEqual(700);
    expect(map).toContain('src/mod00.ts');
    expect(map).toMatch(/more file\(s\) not shown|src\/mod59\.ts/);
  });

  it('reports an empty workspace', async () => {
    t = await createTempWorkspace();
    expect(await buildRepoMap(t.ws, t.ctx.config)).toBe('(workspace is empty)');
  });
});
