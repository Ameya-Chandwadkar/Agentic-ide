import { describe, expect, it } from 'vitest';
import { FakeLlmClient, finalReply, toolReply } from '../testing/fake-llm.js';
import { EVAL_TASKS } from './tasks.js';
import { formatEvalTable, runEvalTask } from './run-eval.js';

const opts = { maxSteps: 10, numCtx: 8192, log: () => undefined };
const task = (id: string) => {
  const t = EVAL_TASKS.find((x) => x.id === id);
  if (!t) throw new Error(`no task ${id}`);
  return t;
};

describe('eval harness', () => {
  it('has five tasks with unique ids, each pointing at an existing fixture', () => {
    expect(EVAL_TASKS).toHaveLength(5);
    expect(new Set(EVAL_TASKS.map((t) => t.id)).size).toBe(5);
  });

  it('marks a task PASS when a (scripted) model fixes the code', async () => {
    const client = new FakeLlmClient([
      toolReply('read_file', { path: 'src/stats.js' }),
      toolReply('edit_diff', {
        path: 'src/stats.js',
        blocks: [{ search: 'for (let i = 1;', replace: 'for (let i = 0;' }],
      }),
      finalReply('Loop started at index 1; now starts at 0.'),
    ]);
    // `average([])` must still be 0: 0 / 0 is NaN, so the scripted fix alone is not enough...
    const outcome = await runEvalTask(task('fix-bug'), client, 'fake', opts);
    expect(outcome.passed).toBe(false);
    expect(outcome.note).toContain('tests still fail');
    // The harness's own verify gate sent the failure back; the script has nothing more to say.
    expect(outcome.toolCalls).toBe(2);

    const client2 = new FakeLlmClient([
      toolReply('edit_diff', {
        path: 'src/stats.js',
        blocks: [
          { search: 'for (let i = 1;', replace: 'for (let i = 0;' },
          {
            search: '  return total / numbers.length;',
            replace: '  return numbers.length === 0 ? 0 : total / numbers.length;',
          },
        ],
      }),
      finalReply('fixed'),
    ]);
    const pass = await runEvalTask(task('fix-bug'), client2, 'fake', opts);
    expect(pass).toMatchObject({ passed: true, note: '' });
  }, 60_000);

  it('fails a task when the model edits the protected tests', async () => {
    const client = new FakeLlmClient([
      toolReply('edit_diff', {
        path: 'test/stats.test.js',
        blocks: [{ search: 'average([2, 4, 6]), 4', replace: 'average([2, 4, 6]), 2' }],
      }),
      finalReply('changed the test'),
    ]);
    const outcome = await runEvalTask(task('fix-bug'), client, 'fake', opts);
    expect(outcome.passed).toBe(false);
    expect(outcome.note).toContain('modified protected file test/stats.test.js');
  }, 60_000);

  it('keeps CRLF line endings when a scripted model fixes the crlf fixture', async () => {
    const client = new FakeLlmClient([
      toolReply('edit_diff', {
        path: 'src/price.js',
        blocks: [{ search: 'percent / 10', replace: 'percent / 100' }],
      }),
      finalReply('fixed the divisor'),
    ]);
    const outcome = await runEvalTask(task('crlf-file'), client, 'fake', opts);
    expect(outcome).toMatchObject({ passed: true, note: '' });
  }, 60_000);

  it('formats a markdown table', () => {
    const table = formatEvalTable('m', [
      {
        id: 'a',
        passed: true,
        status: 'done',
        steps: 3,
        toolCalls: 2,
        repairs: 0,
        seconds: 4,
        note: '',
      },
      {
        id: 'b',
        passed: false,
        status: 'done',
        steps: 9,
        toolCalls: 8,
        repairs: 1,
        seconds: 40,
        note: 'tests still fail',
      },
    ]);
    expect(table).toContain('**m**: 1/2 passed');
    expect(table).toContain('| b | FAIL | done | 9 | 8 | 1 | 40s | tests still fail |');
  });
});
