import type { WireEvent } from '@localpilot/protocol';
import { describe, expect, it } from 'vitest';
import type { ChatRecord } from '@localpilot/protocol';
import {
  addApproval,
  addFinal,
  addUser,
  applyEvent,
  emptyTask,
  replayRecords,
  resolveApproval,
} from './chat.js';

const run = (events: WireEvent[]) => events.reduce(applyEvent, emptyTask());

describe('chat reducer', () => {
  it('turns a typical run into thought, tool card with result, diff, check and final answer', () => {
    const view = run([
      { type: 'state', state: 'PLAN', step: 1 },
      { type: 'token', step: 1, kind: 'content', text: '{"thought"' },
      { type: 'thought', step: 1, text: 'read first' },
      { type: 'tool_call', step: 1, tool: 'read_file', args: { path: 'a.ts' } },
      {
        type: 'tool_result',
        step: 1,
        tool: 'read_file',
        ok: true,
        output: '1| x',
        approval: 'not_needed',
      },
      {
        type: 'diff_proposed',
        step: 2,
        path: 'a.ts',
        diff: '-a\n+b',
        isNewFile: false,
        awaitingReview: true,
        lineRanges: [],
      },
      { type: 'verify', step: 2, command: 'npm test', ok: true, output: 'pass' },
      { type: 'done', step: 3, final: 'All done', verified: true },
    ]);
    expect(view.items.map((i) => i.kind)).toEqual(['thought', 'tool', 'diff', 'verify', 'final']);
    const tool = view.items[1];
    expect(tool).toMatchObject({
      kind: 'tool',
      tool: 'read_file',
      result: { ok: true, output: '1| x' },
    });
    expect(view.live).toBe('');
    expect(view.items.at(-1)).toMatchObject({
      kind: 'final',
      text: 'All done',
      verified: true,
      aborted: false,
    });
  });

  it('shows live model output only until the step completes', () => {
    let v = applyEvent(emptyTask(), { type: 'token', step: 1, kind: 'content', text: 'abc' });
    expect(v.live).toBe('abc');
    v = applyEvent(v, { type: 'token', step: 1, kind: 'thinking', text: 'hidden reasoning' });
    expect(v.live).toBe('abc');
    v = applyEvent(v, { type: 'tool_call', step: 1, tool: 'list_dir', args: {} });
    expect(v.live).toBe('');
  });

  it('caps the live buffer', () => {
    const v = applyEvent(emptyTask(), {
      type: 'token',
      step: 1,
      kind: 'content',
      text: 'x'.repeat(5000),
    });
    expect(v.live.length).toBe(600);
  });

  it('attaches results to the matching pending call even with repeated tool names', () => {
    const v = run([
      { type: 'tool_call', step: 1, tool: 'read_file', args: { path: 'a' } },
      {
        type: 'tool_result',
        step: 1,
        tool: 'read_file',
        ok: true,
        output: 'A',
        approval: 'not_needed',
      },
      { type: 'tool_call', step: 2, tool: 'read_file', args: { path: 'b' } },
      {
        type: 'tool_result',
        step: 2,
        tool: 'read_file',
        ok: false,
        output: 'B',
        approval: 'not_needed',
      },
    ]);
    const tools = v.items.flatMap((i) => (i.kind === 'tool' ? [i] : []));
    expect(tools.map((t) => t.result?.output)).toEqual(['A', 'B']);
  });

  it('tracks the working role, model swaps, context usage and aborts', () => {
    let v = run([
      { type: 'phase', role: 'planner', model: 'big:8b', shared: false },
      { type: 'model_swap', phase: 'start', role: 'coder', model: 'code:7b', unloaded: ['big:8b'] },
      { type: 'context', step: 1, usedTokens: 1200, numCtx: 8192 },
    ]);
    expect(v.working).toEqual({ role: 'planner', model: 'big:8b' });
    expect(v.swapping).toBe('code:7b');
    expect(v.context).toEqual({ used: 1200, num: 8192 });
    v = applyEvent(v, {
      type: 'model_swap',
      phase: 'done',
      role: 'coder',
      model: 'code:7b',
      unloaded: [],
      ms: 5,
    });
    expect(v.swapping).toBeUndefined();
    v = applyEvent(v, { type: 'abort', step: 4, reason: 'max_steps', message: 'Ran out of steps' });
    expect(v.items.at(-1)).toMatchObject({
      kind: 'final',
      aborted: true,
      text: 'Ran out of steps',
    });
    expect(v.working).toBeUndefined();
  });

  it('surfaces fallbacks and unrepairable replies as warnings', () => {
    const v = run([
      {
        type: 'model_fallback',
        role: 'coder',
        wanted: 'big:70b',
        using: 'small:3b',
        reason: 'too large',
      },
      { type: 'repair', step: 1, kind: 'failed', detail: 'bad json' },
      { type: 'repair', step: 1, kind: 'deterministic', detail: 'fixed' },
    ]);
    expect(v.items).toHaveLength(2);
    expect(v.items[0]).toMatchObject({ kind: 'info', level: 'warning' });
  });

  it('adds and resolves approvals and user messages', () => {
    let v = addUser(emptyTask(), 'hello');
    v = addApproval(v, 'ap1', {
      kind: 'command',
      tool: 'run_terminal_command',
      command: 'rm x',
      risk: 'dangerous',
      reasons: [],
      reason: 'r',
    });
    expect(v.items.at(-1)).toMatchObject({ kind: 'approval', status: 'pending' });
    v = resolveApproval(v, 'ap1', true);
    expect(v.items.at(-1)).toMatchObject({ status: 'approved' });
    v = resolveApproval(v, 'ap1', false);
    expect(v.items.at(-1)).toMatchObject({ status: 'declined' });
    expect(addFinal(v, 'boom', true).items.at(-1)).toMatchObject({ kind: 'final', aborted: true });
  });
});

describe('replayRecords', () => {
  const at = 't';
  const user = (taskId: string, text: string): ChatRecord => ({ kind: 'user', at, taskId, text });
  const ev = (taskId: string, event: WireEvent): ChatRecord => ({
    kind: 'event',
    at,
    taskId,
    event,
  });
  const done = (
    taskId: string,
    message: string,
    status: 'done' | 'aborted' = 'done',
    reason?: string,
  ): ChatRecord => ({
    kind: 'finished',
    at,
    taskId,
    status,
    message,
    verified: null,
    steps: 1,
    changedFiles: [],
    ...(reason ? { reason } : {}),
  });

  it('rebuilds the same transcript a live run produces', () => {
    const events: WireEvent[] = [
      { type: 'thought', step: 1, text: 'look' },
      { type: 'tool_call', step: 1, tool: 'list_dir', args: {} },
      {
        type: 'tool_result',
        step: 1,
        tool: 'list_dir',
        ok: true,
        output: 'a',
        approval: 'not_needed',
      },
      { type: 'done', step: 2, final: 'Done', verified: true },
    ];
    const live = events.reduce(applyEvent, addUser(emptyTask(), 'hello'));
    const { view, unfinished } = replayRecords([
      user('a', 'hello'),
      ...events.map((e) => ev('a', e)),
      done('a', 'Done'),
    ]);
    expect(view.items.map((i) => i.kind)).toEqual(live.items.map((i) => i.kind));
    expect(unfinished).toBeUndefined();
  });

  it('adds a final answer for failures that only arrive in the finished record, marking model errors retryable', () => {
    const { view } = replayRecords([
      user('a', 'x'),
      done('a', 'Cannot reach Ollama', 'aborted', 'model_error'),
    ]);
    expect(view.items.at(-1)).toMatchObject({ kind: 'final', aborted: true, retryable: true });
  });

  it('reports a task that never finished, and a half-finished earlier task', () => {
    const open = replayRecords([user('a', 'x'), ev('a', { type: 'thought', step: 1, text: 'hm' })]);
    expect(open.unfinished).toBe('a');
    const twice = replayRecords([user('a', 'x'), user('b', 'y'), done('b', 'ok')]);
    expect(twice.unfinished).toBeUndefined();
    expect(twice.view.items.map((i) => i.kind)).toEqual(['user', 'info', 'user', 'final']);
  });

  it('never leaves live typing or a working indicator behind', () => {
    const { view } = replayRecords([
      user('a', 'x'),
      ev('a', { type: 'phase', role: 'coder', model: 'm', shared: false }),
      ev('a', { type: 'token', step: 1, kind: 'content', text: 'abc' }),
    ]);
    expect(view.live).toBe('');
    expect(view.working).toBeUndefined();
  });
});
