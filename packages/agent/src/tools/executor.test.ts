import { readFile } from 'node:fs/promises';
import { afterEach, describe, expect, it } from 'vitest';
import type { PolicyMode } from '../policy/policy.js';
import { type TempWorkspace, createTempWorkspace } from '../testing/temp-workspace.js';
import { ChangeSet } from '../workspace/change-set.js';
import { type ApprovalRequest, ToolExecutor } from './executor.js';
import { DEFAULT_TOOLS } from './index.js';

let t: TempWorkspace;
afterEach(async () => t?.cleanup());

function setup(mode: PolicyMode, answer = true) {
  const requests: ApprovalRequest[] = [];
  const changes = new ChangeSet();
  const executor = new ToolExecutor({
    tools: DEFAULT_TOOLS,
    context: t.ctx,
    changes,
    mode: () => mode,
    approve: (req) => {
      requests.push(req);
      return Promise.resolve(answer);
    },
  });
  return { executor, changes, requests };
}

const edit = { path: 'a.ts', blocks: [{ search: 'const a = 1;', replace: 'const a = 2;' }] };

describe('ToolExecutor', () => {
  it('ask-destructive: applies edits immediately into the review set, without asking', async () => {
    t = await createTempWorkspace({ 'a.ts': 'const a = 1;\n' });
    const { executor, changes, requests } = setup('ask-destructive');
    const ex = await executor.execute('edit_diff', edit);
    expect(ex).toMatchObject({
      approval: 'not_needed',
      decision: { outcome: 'allow', review: true },
    });
    expect(ex.applied?.source).toBe('edit_diff');
    expect(await readFile(t.file('a.ts'), 'utf8')).toBe('const a = 2;\n');
    expect(changes.pending().map((p) => p.relPath)).toEqual(['a.ts']);
    expect(requests).toEqual([]);

    await changes.reject('a.ts');
    expect(await readFile(t.file('a.ts'), 'utf8')).toBe('const a = 1;\n');
  });

  it('ask-always: shows the diff first and writes nothing if declined', async () => {
    t = await createTempWorkspace({ 'a.ts': 'const a = 1;\n' });
    const { executor, requests } = setup('ask-always', false);
    const ex = await executor.execute('edit_diff', edit);
    expect(ex).toMatchObject({ approval: 'declined', result: { ok: false } });
    expect(ex.result.output).toMatch(/rejected the change to a\.ts/);
    expect(requests).toEqual([
      expect.objectContaining({
        kind: 'write',
        relPath: 'a.ts',
        diff: expect.stringContaining('+const a = 2;'),
      }),
    ]);
    expect(await readFile(t.file('a.ts'), 'utf8')).toBe('const a = 1;\n');
  });

  it('runs read-only commands without asking in ask-destructive', async () => {
    t = await createTempWorkspace();
    const { executor, requests } = setup('ask-destructive');
    const ex = await executor.execute('run_terminal_command', { command: 'node --version' });
    expect(ex).toMatchObject({ approval: 'not_needed', result: { ok: true } });
    expect(requests).toEqual([]);
  });

  it('asks before running a mutating command and honours a decline', async () => {
    t = await createTempWorkspace();
    const { executor, requests } = setup('ask-destructive', false);
    const ex = await executor.execute('run_terminal_command', {
      command: "node -e \"require('fs').writeFileSync('x', '1')\"",
    });
    expect(ex).toMatchObject({ approval: 'declined', result: { ok: false } });
    expect(requests[0]).toMatchObject({ kind: 'command', classification: { risk: 'mutating' } });
  });

  it('runs an approved command', async () => {
    t = await createTempWorkspace();
    const { executor } = setup('ask-destructive', true);
    const ex = await executor.execute('run_terminal_command', {
      command: 'node -e "console.log(42)"',
    });
    expect(ex).toMatchObject({ approval: 'approved', result: { ok: true } });
    expect(ex.result.output).toContain('42');
  });

  it('refuses blocked commands without asking, even in auto mode', async () => {
    t = await createTempWorkspace();
    const { executor, requests } = setup('auto');
    const ex = await executor.execute('run_terminal_command', { command: 'rm -rf /' });
    expect(ex).toMatchObject({ approval: 'denied', result: { ok: false } });
    expect(ex.result.output).toMatch(/Command not allowed: refused/);
    expect(requests).toEqual([]);
  });

  it('reports unknown tools and invalid args as tool results', async () => {
    t = await createTempWorkspace();
    const { executor } = setup('auto');
    expect((await executor.execute('delete_all', {})).result.output).toMatch(
      /Unknown tool "delete_all"/,
    );
    expect((await executor.execute('read_file', { path: 1 })).result.output).toMatch(
      /Invalid arguments/,
    );
  });

  it('records every applied write as an undo snapshot', async () => {
    t = await createTempWorkspace({ 'a.ts': 'const a = 1;\n' });
    const { executor, changes } = setup('auto');
    const first = await executor.execute('write_file', { path: 'b.ts', content: 'x' });
    expect(first.result.ok).toBe(true);
    expect(changes.snapshots()).toHaveLength(1);
  });
});
