import { existsSync, readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { type TempWorkspace, createTempWorkspace } from '../testing/temp-workspace.js';
import { runTerminalCommandTool } from './run-terminal-command.js';
import type { ToolContext, ToolResult } from './types.js';

let t: TempWorkspace;
afterEach(async () => t?.cleanup());

async function run(args: unknown, ctx: ToolContext): Promise<ToolResult> {
  const prepared = await runTerminalCommandTool.prepare(args, ctx);
  return prepared.ok ? prepared.run() : prepared.result;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('run_terminal_command', () => {
  it('runs in the workspace and reports output and exit code', async () => {
    t = await createTempWorkspace({ 'hello.txt': 'hi there' });
    const r = await run(
      { command: `node -e "console.log(require('fs').readFileSync('hello.txt','utf8'))"` },
      t.ctx,
    );
    expect(r.output).toContain('hi there');
    expect(r).toMatchObject({ ok: true, data: { exit_code: 0, timed_out: false } });
  });

  it('reports non-zero exit codes as failures', async () => {
    t = await createTempWorkspace();
    const r = await run({ command: 'node -e "process.exit(3)"' }, t.ctx);
    expect(r).toMatchObject({ ok: false, data: { exit_code: 3 } });
    expect(r.output).toMatch(/\[exit code 3,/);
  });

  it('runs in a subdirectory and refuses a cwd outside the workspace', async () => {
    t = await createTempWorkspace({ 'sub/marker.txt': 'm' });
    const r = await run(
      { command: `node -e "console.log(require('fs').existsSync('marker.txt'))"`, cwd: 'sub' },
      t.ctx,
    );
    expect(r.output).toContain('true');
    const prepared = await runTerminalCommandTool.prepare({ command: 'ls', cwd: '..' }, t.ctx);
    expect(!prepared.ok && prepared.result.output).toMatch(/outside the workspace/);
  });

  it('classifies the command for the policy engine', async () => {
    t = await createTempWorkspace();
    const prepared = await runTerminalCommandTool.prepare({ command: 'git push' }, t.ctx);
    expect(prepared.ok && prepared.subject).toMatchObject({
      kind: 'command',
      command: 'git push',
      classification: { risk: 'dangerous' },
    });
  });

  it('kills the whole process tree on timeout', async () => {
    t = await createTempWorkspace();
    const script = `require('fs').writeFileSync('child.pid', String(process.pid)); setInterval(() => {}, 1000)`;
    const started = Date.now();
    const r = await run({ command: `node -e "${script}"`, timeout_ms: 5000 }, t.ctx);
    expect(r).toMatchObject({ ok: false, data: { timed_out: true } });
    expect(r.output).toMatch(/timed out after 5000 ms; process tree killed/);
    expect(Date.now() - started).toBeLessThan(15_000);

    // The grandchild (node, started by the shell) must be dead too.
    expect(existsSync(t.file('child.pid'))).toBe(true);
    const pid = Number(readFileSync(t.file('child.pid'), 'utf8'));
    for (let i = 0; i < 30 && isAlive(pid); i++) await sleep(100);
    expect(isAlive(pid)).toBe(false);
  });

  it('stops the command when the abort signal fires', async () => {
    t = await createTempWorkspace();
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 1500);
    const r = await run(
      { command: 'node -e "setInterval(() => {}, 1000)"' },
      { ...t.ctx, signal: controller.signal },
    );
    expect(r).toMatchObject({ ok: false, data: { aborted: true } });
  });

  it('caps huge output, keeping head and tail', async () => {
    t = await createTempWorkspace({}, { maxOutputChars: 2000 });
    const r = await run(
      { command: `node -e "for (let i = 0; i < 20000; i++) console.log('row ' + i)"` },
      t.ctx,
    );
    expect(r.output.length).toBeLessThan(2600);
    expect(r.output).toContain('row 0');
    expect(r.output).toContain('row 19999');
    expect(r.output).toMatch(/characters omitted/);
    expect(r.data).toMatchObject({ output_truncated: true });
  });
});
