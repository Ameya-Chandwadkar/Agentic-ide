import { afterEach, describe, expect, it } from 'vitest';
import { OllamaClient } from '../ollama.js';
import { type MockServer, sendJson, startMockServer } from '../testing/mock-server.js';
import type { RunningModel } from '../types.js';
import { ModelRouter, type RouterEvent } from './model-router.js';
import { planSwap } from './swap-plan.js';

const GB = 1024 ** 3;
let server: MockServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

interface World {
  installed: Record<string, number>;
  loaded: Map<string, number>;
  calls: string[];
  /** Models whose load request fails with an out-of-memory error. */
  failLoad: Set<string>;
}

async function fakeOllama(installed: Record<string, number>, preloaded: string[] = []) {
  const world: World = {
    installed,
    loaded: new Map(preloaded.map((n) => [n, installed[n] ?? 0])),
    calls: [],
    failLoad: new Set(),
  };
  server = await startMockServer({
    'GET /api/tags': ({ res }) =>
      sendJson(res, 200, {
        models: Object.entries(world.installed).map(([name, size]) => ({ name, size: size * GB })),
      }),
    'GET /api/ps': ({ res }) =>
      sendJson(res, 200, {
        models: [...world.loaded].map(([name, size]) => ({ name, size: size * GB, size_vram: 0 })),
      }),
    'POST /api/generate': ({ res, body }) => {
      const b = body as { model: string; keep_alive: string | number };
      if (b.keep_alive === 0) {
        world.calls.push(`unload ${b.model}`);
        world.loaded.delete(b.model);
        return sendJson(res, 200, { done: true });
      }
      world.calls.push(`load ${b.model}`);
      if (world.failLoad.has(b.model)) {
        return sendJson(res, 500, {
          error: 'model requires more system memory (12 GiB) than is available',
        });
      }
      world.loaded.set(b.model, world.installed[b.model] ?? 0);
      return sendJson(res, 200, { done: true });
    },
  });
  const client = new OllamaClient({ baseUrl: server.baseUrl });
  return { world, client };
}

function router(
  client: OllamaClient,
  roles: ConstructorParameters<typeof ModelRouter>[0]['roles'],
  extra: { budgetGb?: number } = {},
) {
  const events: RouterEvent[] = [];
  const r = new ModelRouter({
    client,
    roles,
    budgetBytes: (extra.budgetGb ?? 10) * GB,
    settleTimeoutMs: 2000,
    onEvent: (e) => events.push(e),
  });
  return { r, events };
}

describe('ModelRouter swapping', () => {
  it('unloads the idle large model before loading the next one', async () => {
    const { world, client } = await fakeOllama({ 'qwen3:8b': 5.2, 'qwen2.5-coder:7b': 4.7 }, [
      'qwen3:8b',
    ]);
    const { r, events } = router(client, { planner: 'qwen3:8b', coder: 'qwen2.5-coder:7b' });

    const planner = await r.acquire('planner');
    expect(planner).toMatchObject({ model: 'qwen3:8b', shared: false });
    expect(world.calls).toEqual([]); // already resident: no swap
    planner.release();

    const coder = await r.acquire('coder');
    expect(coder.model).toBe('qwen2.5-coder:7b');
    expect(world.calls).toEqual(['unload qwen3:8b', 'load qwen2.5-coder:7b']);
    expect([...world.loaded.keys()]).toEqual(['qwen2.5-coder:7b']);
    expect(events.map((e) => e.type)).toEqual(['model_swap', 'model_swap']);
    expect(events[0]).toMatchObject({ phase: 'start', unloaded: ['qwen3:8b'] });
    expect(events[1]).toMatchObject({ phase: 'done', model: 'qwen2.5-coder:7b' });
    expect(events[1]?.type === 'model_swap' && typeof events[1].ms).toBe('number');
  });

  it('does not swap when roles share one model', async () => {
    const { world, client } = await fakeOllama({ 'm:7b': 4.7 }, ['m:7b']);
    const { r } = router(client, { planner: 'm:7b', coder: 'm:7b', reviewer: 'm:7b' });
    expect(r.singleModel).toBe(true);
    const a = await r.acquire('planner');
    const b = await r.acquire('coder');
    expect([a.model, b.model]).toEqual(['m:7b', 'm:7b']);
    expect(b.shared).toBe(true);
    expect(world.calls).toEqual([]);
  });

  it('keeps a small explainer resident next to a busy large model', async () => {
    const { world, client } = await fakeOllama({ 'big:7b': 4.7, 'tiny:1.5b': 1 }, ['big:7b']);
    const { r } = router(client, { coder: 'big:7b', explainer: 'tiny:1.5b' });
    const coder = await r.acquire('coder');
    const explainer = await r.acquire('explainer');
    expect(explainer).toMatchObject({ model: 'tiny:1.5b', shared: false, numCtx: 4096 });
    expect(world.calls).toEqual(['load tiny:1.5b']); // nothing evicted
    expect(coder.numCtx).toBe(8192);
  });

  it('never evicts a busy model for the explainer: it shares the busy one instead', async () => {
    const { world, client } = await fakeOllama({ 'big:7b': 4.7, 'mid:3b': 2 }, ['big:7b']);
    const { r, events } = router(client, { coder: 'big:7b', explainer: 'mid:3b' }, { budgetGb: 5 });
    await r.acquire('coder'); // held
    const explainer = await r.acquire('explainer');
    expect(explainer).toMatchObject({ model: 'big:7b', shared: true });
    expect(world.calls).toEqual([]);
    expect(events.some((e) => e.type === 'model_shared')).toBe(true);
  });
});

describe('ModelRouter budget and fallback', () => {
  it('refuses a model over the budget and falls back to a smaller one', async () => {
    const { world, client } = await fakeOllama({
      'qwen3:14b': 9,
      'qwen2.5-coder:7b': 4.7,
      'qwen2.5-coder:1.5b': 1,
    });
    const { r, events } = router(client, { planner: 'qwen3:14b' }, { budgetGb: 6 });
    const lease = await r.acquire('planner');
    expect(lease.model).toBe('qwen2.5-coder:7b');
    expect(lease.fallbackFrom).toBe('qwen3:14b');
    expect(world.calls).toEqual(['load qwen2.5-coder:7b']); // the 9 GB model was never requested
    expect(events.find((e) => e.type === 'model_fallback')).toMatchObject({
      wanted: 'qwen3:14b',
      using: 'qwen2.5-coder:7b',
      reason: expect.stringContaining('larger than the 6.0 GB memory budget'),
    });
  });

  it('falls back when the server fails to load a model, and remembers it', async () => {
    const { world, client } = await fakeOllama({
      'qwen2.5-coder:14b': 8.5,
      'qwen2.5-coder:7b': 4.7,
    });
    world.failLoad.add('qwen2.5-coder:14b');
    const { r, events } = router(client, {
      coder: { model: 'qwen2.5-coder:14b', fallbacks: ['qwen2.5-coder:7b'] },
    });

    const first = await r.acquire('coder');
    expect(first).toMatchObject({ model: 'qwen2.5-coder:7b', fallbackFrom: 'qwen2.5-coder:14b' });
    expect(world.calls).toEqual(['load qwen2.5-coder:14b', 'load qwen2.5-coder:7b']);
    const fb = events.find((e) => e.type === 'model_fallback');
    expect(fb && 'reason' in fb && fb.reason).toMatch(/failed to load.*more system memory/);

    first.release();
    world.calls.length = 0;
    await r.acquire('coder');
    expect(world.calls).toEqual([]); // 14b is not retried; 7b is already loaded
  });

  it('falls back when the configured model is not installed', async () => {
    const { client } = await fakeOllama({ 'llama3.2:3b': 2 });
    const { r } = router(client, { reviewer: 'qwen3:8b' });
    const lease = await r.acquire('reviewer');
    expect(lease).toMatchObject({ model: 'llama3.2:3b', fallbackFrom: 'qwen3:8b' });
  });

  it('fails with an actionable error when nothing can be loaded', async () => {
    const { client } = await fakeOllama({});
    const { r } = router(client, { coder: 'qwen2.5-coder:7b' });
    await expect(r.acquire('coder')).rejects.toThrow(
      /qwen2\.5-coder:7b is not installed \(run `ollama pull qwen2\.5-coder:7b`\)/,
    );
  });

  it('uses the coder model for roles without their own setting', async () => {
    const { client } = await fakeOllama({ 'm:7b': 4.7 }, ['m:7b']);
    const { r } = router(client, { coder: 'm:7b' });
    expect((await r.acquire('reviewer')).model).toBe('m:7b');
  });

  it('serialises concurrent acquires so swaps never interleave', async () => {
    const { world, client } = await fakeOllama({ 'a:7b': 4.7, 'b:7b': 4.7 });
    const { r } = router(client, { planner: 'a:7b', coder: 'b:7b' });
    const [pa, pb] = await Promise.all(
      [r.acquire('planner'), r.acquire('coder')].map((p) => p.catch((e: unknown) => e)),
    );
    // The planner is held while the coder asks: the coder cannot evict it, so it must fail or share.
    expect(world.calls[0]).toBe('load a:7b');
    expect(pa).toMatchObject({ model: 'a:7b' });
    expect(pb instanceof Error).toBe(true);
  });
});

describe('planSwap', () => {
  const running = (...rows: [string, number][]): RunningModel[] =>
    rows.map(([name, gb]) => ({ name, sizeBytes: gb * GB, sizeVramBytes: 0 }));
  const target = (name: string, gb: number) => ({ name, sizeBytes: gb * GB });

  it('evicts the least recently used idle model first', () => {
    const plan = planSwap({
      running: running(['a', 3], ['b', 3], ['c', 3]),
      target: target('t', 3),
      pinned: new Set(),
      budgetBytes: 10 * GB,
      lastUsed: new Map([
        ['a', 30],
        ['b', 10],
        ['c', 20],
      ]),
    });
    expect(plan).toEqual({ ok: true, unload: ['b'], resultingBytes: 9 * GB });
  });

  it('never evicts pinned models and reports why it cannot fit', () => {
    const plan = planSwap({
      running: running(['busy', 6]),
      target: target('t', 5),
      pinned: new Set(['busy']),
      budgetBytes: 10 * GB,
      lastUsed: new Map(),
    });
    expect(plan.ok).toBe(false);
    expect(!plan.ok && plan.reason).toMatch(/only one large model|exceed the 10.0 GB budget/);
  });

  it('allows one large model at a time even when RAM would allow two', () => {
    const plan = planSwap({
      running: running(['big-a', 4.7]),
      target: target('big-b', 4.7),
      pinned: new Set(),
      budgetBytes: 12 * GB,
      lastUsed: new Map(),
    });
    expect(plan).toMatchObject({ ok: true, unload: ['big-a'] });
  });

  it('rejects a target bigger than the whole budget', () => {
    const plan = planSwap({
      running: [],
      target: target('huge', 20),
      pinned: new Set(),
      budgetBytes: 10 * GB,
      lastUsed: new Map(),
    });
    expect(plan).toMatchObject({
      ok: false,
      reason: expect.stringContaining('larger than the 10.0 GB'),
    });
  });
});
