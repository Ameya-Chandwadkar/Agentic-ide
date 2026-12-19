import os from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { modelBudgetForMemory, selectModel } from './model-select.js';
import type { ModelInfo } from './types.js';

const GB = 1024 ** 3;
const m = (name: string, gb?: number): ModelInfo => ({
  name,
  sizeBytes: gb === undefined ? undefined : gb * GB,
});

// Selection depends on the machine's RAM by default; pin it so tests behave the same everywhere.
beforeEach(() => {
  vi.spyOn(os, 'totalmem').mockReturnValue(32 * GB);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('modelBudgetForMemory', () => {
  it('is half of RAM, capped at 10 GB', () => {
    expect(modelBudgetForMemory(8 * GB)).toBe(4 * GB);
    expect(modelBudgetForMemory(16 * GB)).toBe(8 * GB);
    expect(modelBudgetForMemory(64 * GB)).toBe(10 * GB);
  });

  it('is used by selectModel: an 8 GB laptop gets the 3B coder, not the 7B', () => {
    vi.spyOn(os, 'totalmem').mockReturnValue(8 * GB);
    const sel = selectModel([m('qwen2.5-coder:3b', 1.9), m('qwen2.5-coder:7b', 4.7)]);
    expect(sel.model).toBe('qwen2.5-coder:3b');
  });
});

describe('selectModel', () => {
  it('prefers a coder family over a general model', () => {
    const sel = selectModel([
      m('llama3.1:8b', 4.9),
      m('qwen2.5-coder:7b', 4.7),
      m('qwen3:8b', 5.2),
    ]);
    expect(sel).toEqual({ model: 'qwen2.5-coder:7b', reason: 'auto-selected coder model' });
  });

  it('picks the largest coder model that fits the RAM budget', () => {
    const sel = selectModel([
      m('qwen2.5-coder:1.5b', 1),
      m('qwen2.5-coder:7b', 4.7),
      m('qwen2.5-coder:32b', 19),
    ]);
    expect(sel.model).toBe('qwen2.5-coder:7b');
  });

  it('ranks families in preference order', () => {
    expect(selectModel([m('codellama:7b', 3.8), m('deepseek-coder-v2:16b', 8.9)]).model).toBe(
      'deepseek-coder-v2:16b',
    );
  });

  it('ignores embedding models', () => {
    const sel = selectModel([m('nomic-embed-text:latest', 0.3), m('llama3.2:3b', 2)]);
    expect(sel).toEqual({
      model: 'llama3.2:3b',
      reason: 'auto-selected general model (no coder model installed)',
    });
  });

  it('falls back to an over-budget model when nothing fits, and says so', () => {
    const sel = selectModel([m('qwen2.5-coder:32b', 19)], { maxSizeBytes: 10 * GB });
    expect(sel.model).toBe('qwen2.5-coder:32b');
    expect(sel.reason).toContain('exceeds the RAM budget');
  });

  it('honours an installed override, treating :latest as implicit', () => {
    expect(
      selectModel([m('mistral:latest'), m('qwen2.5-coder:7b')], { override: 'mistral' }),
    ).toEqual({ model: 'mistral:latest', reason: 'user override' });
  });

  it('rejects an override that is not installed, listing what is', () => {
    expect(() => selectModel([m('qwen2.5-coder:7b')], { override: 'gpt-4' })).toThrow(
      /not installed. Installed: qwen2.5-coder:7b/,
    );
  });

  it('explains how to install a model when none are usable', () => {
    expect(() => selectModel([m('nomic-embed-text')])).toThrow(/ollama pull/);
    expect(() => selectModel([])).toThrow(/No chat models installed/);
  });
});
