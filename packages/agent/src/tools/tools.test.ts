import { readFile } from 'node:fs/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { type TempWorkspace, createTempWorkspace } from '../testing/temp-workspace.js';
import { ChangeSet } from '../workspace/change-set.js';
import { editDiffTool } from './edit-diff.js';
import { grepSearchTool } from './grep-search.js';
import { listDirTool } from './list-dir.js';
import { readFileTool } from './read-file.js';
import type { Tool, ToolContext, ToolResult } from './types.js';
import { writeFileTool } from './write-file.js';

let t: TempWorkspace;
afterEach(async () => t?.cleanup());

async function run(tool: Tool, args: unknown, ctx: ToolContext): Promise<ToolResult> {
  const prepared = await tool.prepare(args, ctx);
  return prepared.ok ? prepared.run() : prepared.result;
}

/** Applies a write tool's proposed change, like the executor does. */
async function runAndApply(tool: Tool, args: unknown, ctx: ToolContext): Promise<ToolResult> {
  const r = await run(tool, args, ctx);
  if (r.change) await new ChangeSet().apply(r.change, { review: false, source: tool.name });
  return r;
}

const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join('\n') + '\n';

describe('read_file', () => {
  it('returns numbered lines for a range', async () => {
    t = await createTempWorkspace({ 'a.txt': lines(10) });
    const r = await run(readFileTool, { path: 'a.txt', start_line: 3, end_line: 4 }, t.ctx);
    expect(r).toMatchObject({
      ok: true,
      data: { start_line: 3, end_line: 4, total_lines: 10, truncated: false },
    });
    expect(r.output).toBe('a.txt (lines 3-4 of 10)\n3 | line 3\n4 | line 4');
  });

  it('caps at 200 lines with a truncated flag and a next-range hint', async () => {
    t = await createTempWorkspace({ 'big.txt': lines(450) });
    const r = await run(readFileTool, { path: 'big.txt' }, t.ctx);
    expect(r.data).toMatchObject({
      start_line: 1,
      end_line: 200,
      total_lines: 450,
      truncated: true,
      next_range: { start_line: 201, end_line: 400 },
    });
    expect(r.output).toContain(
      '[truncated: 250 more line(s). Next: read_file {"path":"big.txt","start_line":201,"end_line":400}]',
    );
  });

  it('rejects binary files, directories, bad ranges and escapes', async () => {
    t = await createTempWorkspace({
      'bin.dat': Buffer.from([1, 0, 2]),
      'dir/x.txt': 'x',
      's.txt': 'a\n',
    });
    expect((await run(readFileTool, { path: 'bin.dat' }, t.ctx)).output).toMatch(/binary/);
    expect((await run(readFileTool, { path: 'dir' }, t.ctx)).output).toMatch(
      /directory; use list_dir/,
    );
    expect((await run(readFileTool, { path: 's.txt', start_line: 5 }, t.ctx)).output).toMatch(
      /past the end/,
    );
    expect(await run(readFileTool, { path: '../x' }, t.ctx)).toMatchObject({
      ok: false,
      output: expect.stringMatching(/outside the workspace/),
    });
    expect((await run(readFileTool, { path: 'missing.txt' }, t.ctx)).output).toMatch(
      /No such file/,
    );
    expect((await run(readFileTool, { path: 5 }, t.ctx)).output).toMatch(
      /Invalid arguments for read_file: path/,
    );
  });
});

describe('write_file', () => {
  it('creates new files with parent directories', async () => {
    t = await createTempWorkspace();
    const r = await runAndApply(
      writeFileTool,
      { path: 'src/new/mod.ts', content: 'export {};\n' },
      t.ctx,
    );
    expect(r).toMatchObject({ ok: true, output: 'Created src/new/mod.ts (1 line(s)).' });
    expect(await readFile(t.file('src/new/mod.ts'), 'utf8')).toBe('export {};\n');
  });

  it('preserves CRLF line endings and BOM of the file it replaces', async () => {
    t = await createTempWorkspace({ 'w.txt': '﻿old\r\nfile\r\n' });
    await runAndApply(writeFileTool, { path: 'w.txt', content: 'new\ncontent\n' }, t.ctx);
    expect(await readFile(t.file('w.txt'), 'utf8')).toBe('﻿new\r\ncontent\r\n');
  });

  it('only proposes; nothing is written until the change is applied', async () => {
    t = await createTempWorkspace({ 'a.txt': 'a' });
    const r = await run(writeFileTool, { path: 'a.txt', content: 'b' }, t.ctx);
    expect(r.change).toMatchObject({ before: 'a', after: 'b' });
    expect(await readFile(t.file('a.txt'), 'utf8')).toBe('a');
  });
});

describe('edit_diff', () => {
  it('edits with exact and fuzzy blocks, preserving CRLF/BOM, and reports changed ranges', async () => {
    t = await createTempWorkspace({ 'e.ts': '﻿function a() {\r\n    return 1;\r\n}\r\n' });
    const r = await runAndApply(
      editDiffTool,
      { path: 'e.ts', blocks: [{ search: 'return   1;', replace: 'return 2;' }] },
      t.ctx,
    );
    expect(r.ok).toBe(true);
    expect(r.output).toMatch(
      /1 block\(s\) applied \(\+1 -1 lines\), 1 matched ignoring whitespace/,
    );
    expect(r.data).toMatchObject({ line_ranges: [{ start: 2, end: 2 }] });
    expect(await readFile(t.file('e.ts'), 'utf8')).toBe(
      '﻿function a() {\r\n    return 2;\r\n}\r\n',
    );
  });

  it('rejects ambiguous edits without touching the file', async () => {
    t = await createTempWorkspace({ 'd.ts': 'x();\ny();\nx();\n' });
    const r = await runAndApply(
      editDiffTool,
      { path: 'd.ts', blocks: [{ search: 'x();', replace: 'z();' }] },
      t.ctx,
    );
    expect(r).toMatchObject({
      ok: false,
      output: expect.stringMatching(/not applied.*matches 2 locations \(lines 1, 3\)/s),
    });
    expect(await readFile(t.file('d.ts'), 'utf8')).toBe('x();\ny();\nx();\n');
  });

  it('points missing files to write_file', async () => {
    t = await createTempWorkspace();
    const r = await run(
      editDiffTool,
      { path: 'nope.ts', blocks: [{ search: 'a', replace: 'b' }] },
      t.ctx,
    );
    expect(r.output).toMatch(/does not exist. Use write_file/);
  });
});

describe('list_dir', () => {
  it('lists a tree, respecting .gitignore and default ignores', async () => {
    t = await createTempWorkspace({
      '.gitignore': 'secret.env\nlogs/\n',
      'src/a.ts': '',
      'src/sub/b.ts': '',
      'src/sub/deep/c.ts': '',
      'src/.gitignore': 'generated.ts\n',
      'src/generated.ts': '',
      'secret.env': '',
      'logs/x.log': '',
      'node_modules/pkg/index.js': '',
      'README.md': '',
    });
    const r = await run(listDirTool, { path: '.', depth: 3 }, t.ctx);
    expect(r.output).toBe(
      [
        './ (8 entries, depth 3)',
        'src/',
        '  sub/',
        '    deep/',
        '    b.ts',
        '  .gitignore',
        '  a.ts',
        '.gitignore',
        'README.md',
      ].join('\n'),
    );
  });

  it('honours depth and the entry cap', async () => {
    t = await createTempWorkspace(
      { 'a/b/c.txt': '', x1: '', x2: '', x3: '' },
      { listMaxEntries: 3 },
    );
    const r = await run(listDirTool, { depth: 1 }, t.ctx);
    expect(r.data).toMatchObject({ entries: 3, truncated: true });
    expect(r.output).toContain('[truncated at 3 entries');
  });
});

describe('grep_search', () => {
  it('finds matches grouped by file and respects .gitignore', async () => {
    t = await createTempWorkspace({
      '.gitignore': 'ignored/\n',
      'src/a.ts': 'const parseInput = 1;\nconst other = 2;\n',
      'src/b.ts': 'export function parseInput() {}\n',
      'ignored/c.ts': 'parseInput',
      'node_modules/x/index.js': 'parseInput',
    });
    const r = await run(grepSearchTool, { pattern: 'parseInput' }, t.ctx);
    expect(r.ok).toBe(true);
    expect(r.data?.['matches']).toEqual([
      { path: 'src/a.ts', line: 1, text: 'const parseInput = 1;' },
      { path: 'src/b.ts', line: 1, text: 'export function parseInput() {}' },
    ]);
    expect(r.output).toMatch(/^2 match\(es\) in 2 file\(s\)/);
  });

  it('supports literal patterns, globs and result caps', async () => {
    t = await createTempWorkspace({
      'a.ts': 'a.b()\naxb()\n',
      'a.md': 'a.b()\n',
      'many.txt': Array.from({ length: 30 }, () => 'hit').join('\n'),
    });
    const literal = await run(
      grepSearchTool,
      { pattern: 'a.b(', literal: true, glob: '*.ts' },
      t.ctx,
    );
    expect(literal.data?.['matches']).toEqual([{ path: 'a.ts', line: 1, text: 'a.b()' }]);
    const capped = await run(grepSearchTool, { pattern: 'hit', max_results: 5 }, t.ctx);
    expect(capped.data).toMatchObject({ truncated: true });
    expect((capped.data?.['matches'] as unknown[]).length).toBe(5);
  });

  it('reports no matches and regex errors', async () => {
    t = await createTempWorkspace({ 'a.ts': 'x' });
    expect((await run(grepSearchTool, { pattern: 'zzz' }, t.ctx)).output).toMatch(/No matches/);
    expect(await run(grepSearchTool, { pattern: '(unclosed' }, t.ctx)).toMatchObject({
      ok: false,
      output: expect.stringMatching(/grep_search failed/),
    });
    expect((await run(grepSearchTool, { pattern: 'x', path: '..' }, t.ctx)).output).toMatch(
      /outside the workspace/,
    );
  });
});
