import type { ChatDelta, ChatRequest, LlmClient, ModelDetails, ModelInfo } from '@localpilot/llm';
import { InsightEntry } from '@localpilot/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PipelineEvent } from '../agent/pipeline.js';
import { runAgent } from '../agent/loop.js';
import { FakeLlmClient, finalReply, toolReply } from '../testing/fake-llm.js';
import { type TempWorkspace, createTempWorkspace } from '../testing/temp-workspace.js';
import { Explainer, type ExplainerOptions } from './explainer.js';

/** A model server whose replies take `delayMs` and can be aborted. */
class SlowClient implements LlmClient {
  readonly kind = 'ollama' as const;
  readonly baseUrl = 'http://127.0.0.1:0';
  readonly requests: ChatRequest[] = [];
  constructor(
    private readonly reply: () => string,
    private readonly delayMs = 0,
  ) {}
  listModels(): Promise<ModelInfo[]> {
    return Promise.resolve([]);
  }
  show(model: string): Promise<ModelDetails> {
    return Promise.resolve({ name: model, capabilities: [] });
  }
  async *chat(req: ChatRequest): AsyncIterable<ChatDelta> {
    this.requests.push(req);
    if (this.delayMs > 0) {
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, this.delayMs);
        req.signal?.addEventListener('abort', () => {
          clearTimeout(t);
          reject(new Error('aborted'));
        });
      });
    }
    yield { type: 'content', text: this.reply() };
    yield { type: 'done', stats: {} };
  }
}

const GOOD = JSON.stringify({
  where: [{ path: 'src/a.ts', start_line: 3, end_line: 4 }],
  what: 'Adds a null guard.',
  how: 'Returns early when `input` is undefined before `JSON.parse`.',
  why: 'The plan step asks for input validation.',
});

const diff = (file: string, added: string) =>
  `Index: ${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1,2 @@\n-old\n+${added}\n`;
const diffEvent = (file: string, step: number, added = 'new line'): PipelineEvent => ({
  type: 'diff_proposed',
  step,
  relPath: file,
  diff: diff(file, added),
  isNewFile: false,
  awaitingReview: true,
  lineRanges: [{ start: 3, end: 4 }],
});

function make(client: LlmClient, extra: Partial<ExplainerOptions> = {}) {
  const insights: InsightEntry[] = [];
  const notices: string[] = [];
  const released: number[] = [];
  const explainer = new Explainer({
    client,
    acquire: () =>
      Promise.resolve({ model: 'tiny:1b', numCtx: 8192, release: () => released.push(1) }),
    onInsight: (e) => insights.push(e),
    onNotice: (m) => notices.push(m),
    freeMem: () => 4 * 1024 ** 3,
    ...extra,
  });
  return { explainer, insights, notices, released };
}

let t: TempWorkspace | undefined;
beforeEach(() => vi.useFakeTimers());
afterEach(async () => {
  vi.useRealTimers();
  await t?.cleanup();
  t = undefined;
});

describe('Explainer coalescing and dropping', () => {
  it('merges a burst of edits to one file into a single explanation of the latest', async () => {
    const client = new SlowClient(() => GOOD);
    const { explainer, insights } = make(client);
    explainer.push(diffEvent('src/a.ts', 1, 'first version'));
    explainer.push(diffEvent('src/a.ts', 2, 'second version'));
    explainer.push(diffEvent('src/a.ts', 3, 'third version'));
    expect(client.requests).toHaveLength(0); // nothing runs inside push()
    await vi.advanceTimersByTimeAsync(5000);
    expect(client.requests).toHaveLength(1);
    const prompt = client.requests[0]?.messages.map((m) => m.content).join('\n') ?? '';
    expect(prompt).toContain('third version');
    expect(prompt).not.toContain('first version');
    expect(insights).toHaveLength(1);
    expect(insights[0]).toMatchObject({
      source: 'model',
      trigger: 'diff_proposed',
      model: 'tiny:1b',
    });
    explainer.stop();
  });

  it('allows at most one model call per interval', async () => {
    const client = new SlowClient(() => GOOD);
    const { explainer, insights } = make(client, { minIntervalMs: 3000, debounceMs: 100 });
    explainer.push(diffEvent('src/a.ts', 1));
    await vi.advanceTimersByTimeAsync(200);
    expect(client.requests).toHaveLength(1);
    explainer.push(diffEvent('src/b.ts', 2));
    await vi.advanceTimersByTimeAsync(1500); // only 1.7 s since the first call started
    expect(client.requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(client.requests).toHaveLength(2);
    expect(insights).toHaveLength(2);
    explainer.stop();
  });

  it('drops stale queued work when the loop has moved on', async () => {
    const client = new SlowClient(() => GOOD);
    const { explainer } = make(client);
    for (let i = 1; i <= 6; i++) explainer.push(diffEvent(`src/f${i}.ts`, i));
    await vi.advanceTimersByTimeAsync(5000);
    const prompt = client.requests[0]?.messages.map((m) => m.content).join('\n') ?? '';
    expect(explainer.droppedStale).toBeGreaterThanOrEqual(3);
    expect(prompt).toContain('src/f6.ts');
    expect(prompt).not.toContain('src/f1.ts');
    explainer.stop();
  });

  it('abandons an in-flight explanation once newer work arrives', async () => {
    const client = new SlowClient(() => GOOD, 4000);
    const { explainer, insights } = make(client, { debounceMs: 0, minIntervalMs: 0 });
    explainer.push(diffEvent('src/a.ts', 1));
    await vi.advanceTimersByTimeAsync(10);
    explainer.push(diffEvent('src/b.ts', 2));
    explainer.push(diffEvent('src/c.ts', 3));
    await vi.advanceTimersByTimeAsync(20_000);
    // The first (stale) call was aborted and produced nothing; the newer batch was explained.
    expect(insights.every((i) => i.where[0]?.path !== 'src/a.ts' || i.step !== 1)).toBe(true);
    expect(explainer.droppedStale).toBeGreaterThanOrEqual(1);
    explainer.stop();
  });

  it('skips pure reads unless verbose', async () => {
    const mkRead = (): PipelineEvent => ({
      type: 'tool_result',
      step: 1,
      execution: {
        tool: 'read_file',
        args: { path: 'a.ts' },
        result: { ok: true, output: 'x' },
        decision: undefined,
        approval: 'not_needed',
      },
    });
    const quiet = new SlowClient(() => GOOD);
    const a = make(quiet);
    a.explainer.push(mkRead());
    await vi.advanceTimersByTimeAsync(5000);
    expect(quiet.requests).toHaveLength(0);
    a.explainer.stop();

    const loud = new SlowClient(() => GOOD);
    const b = make(loud, { verbose: true });
    b.explainer.push(mkRead());
    await vi.advanceTimersByTimeAsync(5000);
    expect(loud.requests).toHaveLength(1);
    b.explainer.stop();
  });
});

describe('Explainer output', () => {
  it('requests schema-constrained output with a small context and thread budget', async () => {
    const client = new SlowClient(() => GOOD);
    const { explainer, insights } = make(client, { numThread: 2 });
    explainer.push(diffEvent('src/a.ts', 1));
    await vi.advanceTimersByTimeAsync(5000);
    const req = client.requests[0];
    expect(req?.format).toMatchObject({
      type: 'object',
      required: expect.arrayContaining(['what', 'how', 'why', 'where']),
    });
    expect(req?.options).toMatchObject({ numCtx: 4096, numThread: 2 });
    expect(InsightEntry.safeParse(insights[0]).success).toBe(true);
    expect(insights[0]?.where).toEqual([{ path: 'src/a.ts', start_line: 3, end_line: 4 }]);
    explainer.stop();
  });

  it('falls back to a diff-derived explanation when the model returns invalid output', async () => {
    const client = new SlowClient(() => '{"what": 5}');
    const { explainer, insights, released } = make(client);
    explainer.push({ type: 'thought', step: 1, text: 'Guard against undefined input' });
    explainer.push(diffEvent('src/a.ts', 1, 'if (input === undefined) return;'));
    await vi.advanceTimersByTimeAsync(5000);
    expect(insights).toHaveLength(1);
    const e = insights[0];
    expect(e).toMatchObject({
      source: 'fallback',
      where: [{ path: 'src/a.ts', start_line: 3, end_line: 4 }],
    });
    expect(e?.what).toBe('Changed src/a.ts (+1 -1 lines).');
    expect(e?.how).toContain('if (input === undefined) return;');
    expect(e?.why).toBe('Guard against undefined input');
    expect(InsightEntry.safeParse(e).success).toBe(true);
    expect(released).toHaveLength(1); // the model slot is always released
    explainer.stop();
  });

  it('falls back when the model is slow past the timeout', async () => {
    const client = new SlowClient(() => GOOD, 60_000);
    const { explainer, insights } = make(client, {
      timeoutMs: 2000,
      debounceMs: 0,
      minIntervalMs: 0,
    });
    explainer.push(diffEvent('src/a.ts', 1));
    await vi.advanceTimersByTimeAsync(5000);
    expect(insights[0]).toMatchObject({ source: 'fallback' });
    explainer.stop();
  });

  it('pauses itself with a notice when free memory is low', async () => {
    const client = new SlowClient(() => GOOD);
    const { explainer, notices, insights } = make(client, { freeMem: () => 50 * 1024 ** 2 });
    explainer.push(diffEvent('src/a.ts', 1));
    await vi.advanceTimersByTimeAsync(5000);
    expect(client.requests).toHaveLength(0);
    expect(insights).toHaveLength(0);
    expect(notices[0]).toMatch(/Insight paused: free memory is low/);
    expect(explainer.isEnabled).toBe(false);
    explainer.stop();
  });

  it('does nothing while disabled and explains on demand regardless of the queue', async () => {
    const client = new SlowClient(() => GOOD);
    const { explainer, insights } = make(client);
    explainer.setEnabled(false);
    explainer.push(diffEvent('src/a.ts', 1));
    await vi.advanceTimersByTimeAsync(5000);
    expect(client.requests).toHaveLength(0);

    explainer.setEnabled(true);
    const entry = await explainer.explainOnDemand({
      path: 'src/a.ts',
      diff: diff('src/a.ts', 'x'),
      line: 3,
    });
    expect(entry).toMatchObject({ source: 'on_demand', what: 'Adds a null guard.' });
    expect(insights).toHaveLength(1);
    explainer.stop();
  });
});

describe('Explainer never slows the agent', () => {
  it('a 10 s explainer does not delay the main loop', async () => {
    vi.useRealTimers();
    t = await createTempWorkspace({
      'add.js': 'export function add(a, b) {\n  return a - b;\n}\n',
    });
    const slow = new SlowClient(() => GOOD, 10_000);
    const { explainer, insights } = make(slow, {
      debounceMs: 0,
      minIntervalMs: 0,
      timeoutMs: 30_000,
    });
    const agentClient = new FakeLlmClient([
      toolReply('edit_diff', { path: 'add.js', blocks: [{ search: 'a - b', replace: 'a + b' }] }),
      toolReply('read_file', { path: 'add.js' }),
      finalReply('done'),
    ]);
    const started = Date.now();
    const result = await runAgent({
      client: agentClient,
      model: 'fake',
      workspace: t.ws,
      task: 'fix add',
      verifyCommands: [],
      onEvent: (e) => explainer.push(e),
    });
    const elapsed = Date.now() - started;
    expect(result.status).toBe('done');
    expect(elapsed).toBeLessThan(2500); // the explainer is still "thinking" for ~10 s
    expect(slow.requests.length).toBeGreaterThanOrEqual(1); // it did start working in parallel
    expect(insights).toHaveLength(0); // ...and had not finished when the agent did
    explainer.stop(); // aborts the in-flight call
  }, 15_000);

  it('a throwing or failing explainer cannot break push()', () => {
    const client = new SlowClient(() => {
      throw new Error('boom');
    });
    const { explainer } = make(client, { acquire: () => Promise.reject(new Error('no model')) });
    expect(() => explainer.push(diffEvent('src/a.ts', 1))).not.toThrow();
    expect(() => explainer.push({ type: 'weird' } as unknown as PipelineEvent)).not.toThrow();
    explainer.stop();
  });
});
