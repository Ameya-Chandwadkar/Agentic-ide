import { readFile } from 'node:fs/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { LlmError } from '@localpilot/llm';
import { MemorySessionLog } from '../session/session-log.js';
import { FakeLlmClient, finalReply, toolReply } from '../testing/fake-llm.js';
import { type TempWorkspace, createTempWorkspace } from '../testing/temp-workspace.js';
import { type AgentEvent, type AgentOptions, runAgent } from './loop.js';

let t: TempWorkspace;
afterEach(async () => t?.cleanup());

const SRC = 'export function add(a, b) {\n  return a - b;\n}\n';
const fix = {
  path: 'add.js',
  blocks: [{ search: '  return a - b;', replace: '  return a + b;' }],
};

function run(client: FakeLlmClient, extra: Partial<AgentOptions> = {}) {
  const events: AgentEvent[] = [];
  const promise = runAgent({
    client,
    model: 'fake-coder:7b',
    workspace: t.ws,
    task: 'fix add',
    verifyCommands: [],
    onEvent: (e) => events.push(e),
    ...extra,
  });
  return { promise, events };
}

describe('runAgent', () => {
  it('walks PLAN -> ACT -> OBSERVE -> ... -> DONE and applies the edit', async () => {
    t = await createTempWorkspace({ 'add.js': SRC });
    const client = new FakeLlmClient([
      toolReply('read_file', { path: 'add.js' }),
      toolReply('edit_diff', fix),
      finalReply('Changed subtraction to addition.'),
    ]);
    const { promise, events } = run(client);
    const result = await promise;

    expect(result).toMatchObject({
      status: 'done',
      message: 'Changed subtraction to addition.',
      steps: 3,
      toolCalls: 2,
      changedFiles: ['add.js'],
      verified: null,
    });
    expect(await readFile(t.file('add.js'), 'utf8')).toContain('return a + b;');
    const states = events.filter((e) => e.type === 'state').map((e) => e.state);
    expect(states).toEqual([
      'PLAN',
      'PLAN',
      'ACT',
      'OBSERVE',
      'PLAN',
      'ACT',
      'OBSERVE',
      'PLAN',
      'DONE',
    ]);
    // The model saw the file contents in its next prompt, and the repo map in the system prompt.
    const second = client.requests[1]?.messages.map((m) => m.content).join('\n');
    expect(second).toContain('1 | export function add(a, b) {');
    expect(client.requests[0]?.messages[0]?.content).toContain('add.js');
    expect(client.requests[0]?.messages[0]?.content).toContain('export function add(a, b)');
  });

  it('feeds tool errors back so the model can recover', async () => {
    t = await createTempWorkspace({ 'add.js': SRC });
    const client = new FakeLlmClient([
      toolReply('read_file', { path: 'nope.js' }),
      toolReply('edit_diff', {
        path: 'add.js',
        blocks: [{ search: 'return a * b;', replace: 'x' }],
      }),
      toolReply('edit_diff', fix),
      finalReply('done'),
    ]);
    const { promise } = run(client);
    const result = await promise;
    expect(result.status).toBe('done');
    const prompt3 = client.requests[2]?.messages.map((m) => m.content).join('\n');
    expect(prompt3).toContain('Tool result (read_file) FAILED');
    expect(prompt3).toContain('search text not found');
    expect(await readFile(t.file('add.js'), 'utf8')).toContain('a + b');
  });

  it('repairs malformed model output with a re-prompt (max 2 repairs)', async () => {
    t = await createTempWorkspace({ 'add.js': SRC });
    const client = new FakeLlmClient([
      'I will read the file now!',
      '{"thought": "x", "action": {"tool": "read_file", "args": {"path": 5}}}',
      toolReply('read_file', { path: 'add.js' }),
      finalReply('ok'),
    ]);
    const { promise, events } = run(client);
    const result = await promise;
    expect(result).toMatchObject({ status: 'done', repairs: 2, steps: 2 });
    expect(events.filter((e) => e.type === 'repair')).toHaveLength(2);
  });

  it('gives up after repeated invalid output', async () => {
    t = await createTempWorkspace({ 'add.js': SRC });
    const client = new FakeLlmClient(Array.from({ length: 10 }, () => 'not json at all'));
    const { promise } = run(client);
    const result = await promise;
    expect(result).toMatchObject({ status: 'aborted', reason: 'invalid_model_output' });
    expect(client.calls).toBeLessThanOrEqual(6);
  });

  it('retries when the model server is briefly unreachable, then carries on', async () => {
    t = await createTempWorkspace({ 'add.js': SRC });
    const down = () => {
      throw new LlmError('connection', 'Cannot reach Ollama at http://localhost:11434');
    };
    const client = new FakeLlmClient([down, down, finalReply('all good')]);
    const { promise, events } = run(client, { retryDelaysMs: [0, 0, 0] });
    expect(await promise).toMatchObject({ status: 'done', message: 'all good' });
    const warnings = events.flatMap((e) => (e.type === 'warning' ? [e.message] : []));
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toMatch(/not reachable.*Retrying.*1\/3/);
  });

  it('gives up with a clear message once the retries are used up', async () => {
    t = await createTempWorkspace({ 'add.js': SRC });
    const down = () => {
      throw new LlmError('connection', 'Cannot reach Ollama at http://localhost:11434');
    };
    const client = new FakeLlmClient([down, down, down]);
    const result = await run(client, { retryDelaysMs: [0, 0] }).promise;
    expect(result).toMatchObject({ status: 'aborted', reason: 'model_error' });
    expect(result.message).toMatch(/Cannot reach Ollama/);
    expect(client.calls).toBe(3);
  });

  it('does not retry errors that retrying cannot fix', async () => {
    t = await createTempWorkspace({ 'add.js': SRC });
    const missing = () => {
      throw new LlmError('model_not_found', 'Model "x" is not installed');
    };
    const client = new FakeLlmClient([missing, finalReply('never')]);
    const result = await run(client, { retryDelaysMs: [0, 0] }).promise;
    expect(result).toMatchObject({ status: 'aborted', reason: 'model_error' });
    expect(client.calls).toBe(1);
  });

  it('stops waiting between retries when the user presses Stop', async () => {
    t = await createTempWorkspace({ 'add.js': SRC });
    const controller = new AbortController();
    const down = () => {
      throw new LlmError('connection', 'down');
    };
    const client = new FakeLlmClient([down, down]);
    const { promise } = run(client, { retryDelaysMs: [60_000], signal: controller.signal });
    setTimeout(() => controller.abort(), 20);
    expect(await promise).toMatchObject({ status: 'aborted', reason: 'stopped' });
  });

  it('logs the raw prompt and reply of every model call, and repairs', async () => {
    t = await createTempWorkspace({ 'add.js': SRC });
    const log = new MemorySessionLog();
    const client = new FakeLlmClient(['```json\n' + finalReply('fenced') + '\n```']);
    await run(client, { log }).promise;
    const prompts = log.of('prompt') as { step: number; model: string; messages: unknown[] }[];
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toMatchObject({ step: 1, model: 'fake-coder:7b' });
    expect(prompts[0]?.messages.length).toBeGreaterThan(1);
    expect(log.of('response')[0]).toMatchObject({
      ok: true,
      rawReply: expect.stringContaining('fenced'),
    });
    expect(log.of('repair')[0]).toMatchObject({ kind: 'deterministic', step: 1 });
  });

  it('stops at the step limit', async () => {
    t = await createTempWorkspace({ 'add.js': SRC });
    let n = 0;
    const client = new FakeLlmClient(
      Array.from({ length: 10 }, () => () => toolReply('grep_search', { pattern: `x${n++}` })),
    );
    const { promise } = run(client, { maxSteps: 4 });
    expect(await promise).toMatchObject({ status: 'aborted', reason: 'max_steps', steps: 4 });
    expect(client.calls).toBe(4);
  });

  it('detects repeated identical actions: warns, skips the call, then aborts', async () => {
    t = await createTempWorkspace({ 'add.js': SRC });
    const same = toolReply('read_file', { path: 'add.js' });
    const client = new FakeLlmClient(Array.from({ length: 12 }, () => same));
    const { promise, events } = run(client);
    const result = await promise;
    expect(result).toMatchObject({ status: 'aborted', reason: 'repeated_action' });
    expect(result.steps).toBeLessThanOrEqual(7);
    expect(events.some((e) => e.type === 'warning' && /exact read_file call/.test(e.message))).toBe(
      true,
    );
    // Only the first two identical calls actually ran.
    expect(result.toolCalls).toBe(2);
  });

  it('treats argument key order as the same action', async () => {
    t = await createTempWorkspace({ 'add.js': SRC });
    const client = new FakeLlmClient([
      toolReply('read_file', { path: 'add.js', start_line: 1 }),
      toolReply('read_file', { start_line: 1, path: 'add.js' }),
      toolReply('read_file', { path: 'add.js', start_line: 1 }),
      finalReply('x'),
    ]);
    const { promise, events } = run(client);
    await promise;
    expect(events.filter((e) => e.type === 'warning')).toHaveLength(1);
  });

  it('stops promptly when aborted, even mid-run', async () => {
    t = await createTempWorkspace({ 'add.js': SRC });
    const controller = new AbortController();
    const client = new FakeLlmClient([
      toolReply('read_file', { path: 'add.js' }),
      () => {
        controller.abort();
        return toolReply('read_file', { path: 'add.js', start_line: 2 });
      },
      finalReply('never reached'),
    ]);
    const { promise } = run(client, { signal: controller.signal });
    expect(await promise).toMatchObject({ status: 'aborted', reason: 'stopped' });
    expect(client.calls).toBe(2);
  });

  it('reports a model backend failure as an abort, not a throw', async () => {
    t = await createTempWorkspace({ 'add.js': SRC });
    const client = new FakeLlmClient([]);
    const { promise } = run(client);
    const result = await promise;
    expect(result).toMatchObject({ status: 'aborted', reason: 'model_error' });
    expect(result.message).toMatch(/script exhausted/);
  });

  it('respects the policy: declined commands are reported to the model, writes can be rejected', async () => {
    t = await createTempWorkspace({ 'add.js': SRC });
    const client = new FakeLlmClient([
      toolReply('run_terminal_command', { command: 'rm -rf add.js' }),
      toolReply('edit_diff', fix),
      finalReply('could not run it'),
    ]);
    const { promise, events } = run(client, { mode: 'ask-always' });
    const result = await promise; // no approver => everything is declined
    expect(result.status).toBe('done');
    expect(result.changedFiles).toEqual([]);
    expect(await readFile(t.file('add.js'), 'utf8')).toBe(SRC);
    const approvals = events.filter((e) => e.type === 'approval');
    expect(approvals).toHaveLength(2);
    expect(approvals.every((a) => !a.approved)).toBe(true);
  });

  it('lets an approver allow a write in ask-always mode', async () => {
    t = await createTempWorkspace({ 'add.js': SRC });
    const client = new FakeLlmClient([toolReply('edit_diff', fix), finalReply('fixed')]);
    const { promise } = run(client, { mode: 'ask-always', approve: () => Promise.resolve(true) });
    const result = await promise;
    expect(result.changedFiles).toEqual(['add.js']);
    expect(await readFile(t.file('add.js'), 'utf8')).toContain('a + b');
  });

  it('compacts old tool output when the context fills up', async () => {
    const big = Array.from({ length: 150 }, (_, i) => `const line${i} = ${i};`).join('\n');
    t = await createTempWorkspace({ 'big.js': big });
    const reads = Array.from({ length: 8 }, (_, i) =>
      toolReply('read_file', { path: 'big.js', start_line: 1 + i, end_line: 150 }),
    );
    const client = new FakeLlmClient([...reads, finalReply('ok')]);
    const { promise, events } = run(client, { numCtx: 3000 });
    await promise;
    expect(events.some((e) => e.type === 'compaction')).toBe(true);
    const last =
      client.requests
        .at(-1)
        ?.messages.map((m) => m.content)
        .join('\n') ?? '';
    expect(last).toContain('[output elided to save context');
  });
});

describe('runAgent verification', () => {
  const PKG = JSON.stringify({ name: 't', scripts: { test: 'node check.js' } });
  const CHECK =
    "const {add}=require('./add.cjs'); if (add(2,3)!==5) { console.error('FAIL add(2,3)'); process.exit(1) }";

  it('runs the project tests before finishing and feeds failures back', async () => {
    t = await createTempWorkspace({
      'package.json': PKG,
      'check.js': CHECK,
      'add.cjs': 'exports.add = (a, b) => a - b;\n',
    });
    const client = new FakeLlmClient([
      finalReply('I think it is fine'), // nothing changed yet: verify is skipped, finishes immediately
    ]);
    const first = run(client, { verifyCommands: undefined });
    expect((await first.promise).verified).toBeNull();

    const client2 = new FakeLlmClient([
      toolReply('edit_diff', { path: 'add.cjs', blocks: [{ search: 'a - b', replace: 'a * b' }] }),
      finalReply('fixed (wrongly)'),
      toolReply('edit_diff', { path: 'add.cjs', blocks: [{ search: 'a * b', replace: 'a + b' }] }),
      finalReply('really fixed'),
    ]);
    const second = run(client2, { verifyCommands: undefined });
    const result = await second.promise;
    expect(result).toMatchObject({
      status: 'done',
      message: 'really fixed',
      verified: true,
      steps: 4,
    });
    const verifies = second.events.filter((e) => e.type === 'verify');
    expect(verifies.map((v) => v.ok)).toEqual([false, true]);
    const prompt = client2.requests[2]?.messages.map((m) => m.content).join('\n');
    expect(prompt).toContain('FAIL add(2,3)');
    expect(prompt).toContain('the task is not finished');
  }, 60_000);

  it('uses explicit verify commands and finishes with a warning if they never pass', async () => {
    t = await createTempWorkspace({ 'add.js': SRC });
    const edit = toolReply('edit_diff', fix);
    const client = new FakeLlmClient([
      edit,
      finalReply('a'),
      finalReply('b'),
      finalReply('c'),
      finalReply('giving up'),
    ]);
    const { promise } = run(client, {
      verifyCommands: ['node -e "process.exit(1)"'],
      maxVerifyRounds: 2,
    });
    const result = await promise;
    expect(result).toMatchObject({ status: 'done', verified: false });
    expect(result.message).toMatch(/verification still failing after 2 attempts/);
  }, 60_000);
});
