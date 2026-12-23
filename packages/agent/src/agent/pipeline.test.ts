import { readFile } from 'node:fs/promises';
import { ModelRouter, type RouterEvent } from '@localpilot/llm';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeOllama } from '../testing/fake-ollama.js';
import { finalReply, toolReply } from '../testing/fake-llm.js';
import { type TempWorkspace, createTempWorkspace } from '../testing/temp-workspace.js';
import { MemorySessionLog } from '../session/session-log.js';
import { type PipelineEvent, runPipeline } from './pipeline.js';

let t: TempWorkspace;
afterEach(async () => t?.cleanup());

const GB = 1024 ** 3;
const SRC = 'export function add(a, b) {\n  // UNIQUE_PLANNER_READ_TEXT\n  return a - b;\n}\n';
const FIX = {
  path: 'add.js',
  blocks: [{ search: '  return a - b;', replace: '  return a + b;' }],
};
const allText = (msgs: readonly { content: string }[]) => msgs.map((m) => m.content).join('\n');

function setup(scripts: ConstructorParameters<typeof FakeOllama>[1], preloaded: string[] = []) {
  const ollama = new FakeOllama({ 'plan:8b': 5, 'code:7b': 4.7, 'tiny:1b': 1 }, scripts, preloaded);
  const swaps: RouterEvent[] = [];
  const router = new ModelRouter({
    client: ollama,
    roles: { planner: 'plan:8b', coder: 'code:7b', reviewer: 'plan:8b' },
    budgetBytes: 10 * GB,
    settleTimeoutMs: 500,
    onEvent: (e) => swaps.push(e),
  });
  const log = new MemorySessionLog('test');
  const events: PipelineEvent[] = [];
  const run = () =>
    runPipeline({
      client: ollama,
      router,
      workspace: t.ws,
      task: 'fix add',
      verifyCommands: [],
      log,
      onEvent: (e) => events.push(e),
    });
  return { ollama, router, swaps, log, events, run };
}

describe('runPipeline (planner -> coder -> reviewer)', () => {
  it('completes across two models, swapping only at phase boundaries, and logs the handoffs', async () => {
    t = await createTempWorkspace({ 'add.js': SRC });
    const { ollama, swaps, log, events, run } = setup(
      {
        'plan:8b': [
          toolReply('read_file', { path: 'add.js' }, 'PLANNER_PRIVATE_THOUGHT'),
          finalReply('1. In add.js fix the operator in add()\n2. Run the checks'),
          finalReply('APPROVE'), // reviewer
        ],
        'code:7b': [toolReply('edit_diff', FIX), finalReply('fixed add')],
      },
      ['plan:8b'],
    );
    const result = await run();

    expect(result).toMatchObject({
      status: 'done',
      message: 'fixed add',
      changedFiles: ['add.js'],
    });
    expect(result.review).toMatchObject({ approved: true });
    expect(result.phases.map((p) => [p.role, p.model])).toEqual([
      ['planner', 'plan:8b'],
      ['coder', 'code:7b'],
      ['reviewer', 'plan:8b'],
    ]);
    expect(await readFile(t.file('add.js'), 'utf8')).toContain('a + b');

    // Swap order: unload the old large model before loading the next; never mid-phase.
    expect(ollama.calls).toEqual([
      'unload plan:8b',
      'load code:7b',
      'unload code:7b',
      'load plan:8b',
    ]);
    expect(swaps.filter((s) => s.type === 'model_swap' && s.phase === 'done')).toHaveLength(2);

    // Handoffs are logged: planner->coder and coder->reviewer.
    const packets = log.of('handoff') as { from_role: string; to_role: string }[];
    expect(packets.map((p) => `${p.from_role}->${p.to_role}`)).toEqual([
      'planner->coder',
      'coder->reviewer',
    ]);
    expect(
      events
        .filter((e) => e.type === 'handoff')
        .map((e) => (e.type === 'handoff' ? e.tokens : 0))
        .every((n) => n <= 1500),
    ).toBe(true);
    expect(
      events.filter((e) => e.type === 'phase').map((e) => (e.type === 'phase' ? e.role : '')),
    ).toEqual(['planner', 'coder', 'reviewer']);
  });

  it('gives the incoming model the packet, and none of the previous model chat', async () => {
    t = await createTempWorkspace({ 'add.js': SRC });
    const { ollama, run } = setup({
      'plan:8b': [
        toolReply('read_file', { path: 'add.js' }, 'PLANNER_PRIVATE_THOUGHT'),
        finalReply('1. In add.js fix the operator in add()', 'PLANNER_FINAL_THOUGHT'),
        finalReply('APPROVE'),
      ],
      'code:7b': [toolReply('edit_diff', FIX), finalReply('fixed')],
    });
    await run();

    const first = ollama.requestsFor('code:7b')[0];
    const prompt = allText(first?.messages ?? []);
    // Packet content is present...
    expect(prompt).toContain('# Handoff: planner -> coder');
    expect(prompt).toContain('In add.js fix the operator in add()');
    expect(prompt).toContain('Already read: add.js');
    expect(prompt).toContain('Task: ');
    // ...but nothing from the planner's conversation: not its thoughts, not tool output it saw.
    expect(prompt).not.toContain('PLANNER_PRIVATE_THOUGHT');
    expect(prompt).not.toContain('PLANNER_FINAL_THOUGHT');
    expect(prompt).not.toContain('UNIQUE_PLANNER_READ_TEXT');
    expect(prompt).not.toContain('Tool result (read_file)');
    // It starts fresh: system prompt + one user message.
    expect(first?.messages.map((m) => m.role)).toEqual(['system', 'user']);

    // The reviewer sees the coder's changes (diff + packet), not the coder's chat.
    const review = allText(ollama.requestsFor('plan:8b').at(-1)?.messages ?? []);
    expect(review).toContain('# Handoff: coder -> reviewer');
    expect(review).toContain('add.js (+1 -1 lines; lines 3)');
    expect(review).toContain('+  return a + b;');
    expect(review).not.toContain('Tool result (edit_diff)');
  });

  it('sends reviewer issues back to the coder for one fix round', async () => {
    t = await createTempWorkspace({ 'add.js': SRC });
    const { ollama, run } = setup({
      'plan:8b': [finalReply('1. fix add'), finalReply('ISSUES:\n1. add.js: missing doc comment')],
      'code:7b': [
        toolReply('edit_diff', FIX),
        finalReply('first pass'),
        toolReply('edit_diff', {
          path: 'add.js',
          blocks: [{ search: 'export function add', replace: '/** Adds. */\nexport function add' }],
        }),
        finalReply('second pass'),
      ],
    });
    const result = await run();
    expect(result.message).toBe('second pass');
    expect(result.review).toMatchObject({ approved: false });
    expect(result.phases.map((p) => p.role)).toEqual(['planner', 'coder', 'reviewer', 'coder']);
    const secondCoder = allText(ollama.requestsFor('code:7b')[2]?.messages ?? []);
    expect(secondCoder).toContain('# Handoff: reviewer -> coder');
    expect(secondCoder).toContain('add.js: missing doc comment');
    expect(await readFile(t.file('add.js'), 'utf8')).toContain('/** Adds. */');
  });

  it('runs as a plain single-agent loop when all roles share one model', async () => {
    t = await createTempWorkspace({ 'add.js': SRC });
    const ollama = new FakeOllama(
      { 'only:7b': 4.7 },
      { 'only:7b': [toolReply('edit_diff', FIX), finalReply('done')] },
      ['only:7b'],
    );
    const router = new ModelRouter({
      client: ollama,
      roles: { planner: 'only:7b', coder: 'only:7b', reviewer: 'only:7b' },
      budgetBytes: 10 * GB,
    });
    const log = new MemorySessionLog();
    const result = await runPipeline({
      client: ollama,
      router,
      workspace: t.ws,
      task: 'fix add',
      verifyCommands: [],
      log,
    });
    expect(result.phases.map((p) => p.role)).toEqual(['coder']);
    expect(result.handoffs).toEqual([]);
    expect(ollama.calls).toEqual([]);
    expect(log.of('handoff')).toEqual([]);
  });

  it('falls back to a smaller model for a role when its model fails to load', async () => {
    t = await createTempWorkspace({ 'add.js': SRC });
    const { ollama, swaps, run } = setup({
      'plan:8b': [finalReply('1. fix add'), finalReply('APPROVE')],
      'code:7b': [],
      'tiny:1b': [toolReply('edit_diff', FIX), finalReply('done on the small model')],
    });
    ollama.failLoad.add('code:7b');
    const result = await run();
    expect(result.message).toBe('done on the small model');
    expect(result.phases[1]).toMatchObject({ role: 'coder', model: 'tiny:1b' });
    expect(swaps.find((s) => s.type === 'model_fallback')).toMatchObject({
      wanted: 'code:7b',
      using: 'tiny:1b',
    });
  });

  it('read-only phases cannot edit files', async () => {
    t = await createTempWorkspace({ 'add.js': SRC });
    const { run } = setup({
      'plan:8b': [toolReply('edit_diff', FIX), finalReply('1. nothing'), finalReply('APPROVE')],
      'code:7b': [finalReply('no changes')],
    });
    await run();
    expect(await readFile(t.file('add.js'), 'utf8')).toBe(SRC); // the planner's edit_diff was refused
  });
});
