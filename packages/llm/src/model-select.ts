import os from 'node:os';
import { LlmError } from './errors.js';
import type { ModelInfo } from './types.js';

/** Coder-tuned families, most preferred first. Matched against the model name. */
export const CODER_FAMILY_PATTERNS: readonly RegExp[] = [
  /qwen[\d.]*-?coder/i,
  /devstral/i,
  /deepseek-coder/i,
  /codestral/i,
  /codeqwen/i,
  /codellama/i,
  /starcoder/i,
  /codegemma/i,
  /granite[\d.]*-code/i,
  /yi-coder/i,
  /opencoder/i,
];

/** General instruct families, used only when no coder model is installed. */
export const GENERAL_FAMILY_PATTERNS: readonly RegExp[] = [
  /qwen/i,
  /llama/i,
  /mistral/i,
  /gemma/i,
  /deepseek/i,
  /phi/i,
  /granite/i,
];

const EMBEDDING_PATTERN = /embed|bge-|minilm|(^|[-/])e5-/i;

/** Default RAM budget for model weights on a 16 GB laptop (see ModelRouter in Phase 3A). */
export const DEFAULT_MODEL_BUDGET_BYTES = 10 * 1024 ** 3;

/**
 * Weight budget for a machine with `totalMemBytes` of RAM: half of it (the OS, the editor and the
 * KV cache need the rest), capped at {@link DEFAULT_MODEL_BUDGET_BYTES}. An 8 GB laptop gets 4 GB
 * (a 3B model); a 16 GB laptop gets 8 GB; 20 GB and up gets the 10 GB cap.
 */
export function modelBudgetForMemory(totalMemBytes: number = os.totalmem()): number {
  return Math.min(DEFAULT_MODEL_BUDGET_BYTES, Math.floor(totalMemBytes * 0.5));
}

export interface ModelSelectOptions {
  /** User-chosen model; must be installed. */
  override?: string;
  /** Skip models larger than this (unless nothing fits). Default {@link modelBudgetForMemory}. */
  maxSizeBytes?: number;
}

export interface ModelSelection {
  model: string;
  reason: string;
}

export function isEmbeddingModel(name: string): boolean {
  return EMBEDDING_PATTERN.test(name);
}

/** Finds `name` among installed models, treating `foo` and `foo:latest` as the same. */
export function findInstalledModel(
  installed: readonly ModelInfo[],
  name: string,
): string | undefined {
  const strip = (n: string) => n.replace(/:latest$/, '');
  return installed.find((m) => m.name === name || strip(m.name) === strip(name))?.name;
}

function familyRank(name: string): number {
  const coder = CODER_FAMILY_PATTERNS.findIndex((p) => p.test(name));
  if (coder >= 0) return coder;
  const general = GENERAL_FAMILY_PATTERNS.findIndex((p) => p.test(name));
  if (general >= 0) return 100 + general;
  return 200;
}

/**
 * Picks the model to use: the user's override if installed, otherwise the best installed coder
 * model (by family preference, then the largest that fits the size budget).
 */
export function selectModel(
  installed: readonly ModelInfo[],
  options: ModelSelectOptions = {},
): ModelSelection {
  const names = installed.map((m) => m.name).join(', ') || '(none)';

  if (options.override !== undefined) {
    const found = findInstalledModel(installed, options.override);
    if (!found) {
      throw new LlmError(
        'model_not_found',
        `Model "${options.override}" is not installed. Installed: ${names}. ` +
          `Pull it with \`ollama pull ${options.override}\` or pick another model.`,
      );
    }
    return { model: found, reason: 'user override' };
  }

  const candidates = installed.filter((m) => !isEmbeddingModel(m.name));
  if (candidates.length === 0) {
    throw new LlmError(
      'model_not_found',
      `No chat models installed (found: ${names}). Install one, e.g. \`ollama pull qwen2.5-coder:7b\`.`,
    );
  }

  const budget = options.maxSizeBytes ?? modelBudgetForMemory();
  const fitting = candidates.filter((m) => m.sizeBytes === undefined || m.sizeBytes <= budget);
  const pool = fitting.length > 0 ? fitting : candidates;

  const ranked = [...pool].sort((a, b) => {
    const byFamily = familyRank(a.name) - familyRank(b.name);
    if (byFamily !== 0) return byFamily;
    return (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0);
  });
  const best = ranked[0];
  if (!best) throw new LlmError('model_not_found', 'No models available.');

  const rank = familyRank(best.name);
  const kind =
    rank < 100
      ? 'coder model'
      : rank < 200
        ? 'general model (no coder model installed)'
        : 'only available model';
  const overBudget = fitting.length === 0 ? '; every installed model exceeds the RAM budget' : '';
  return { model: best.name, reason: `auto-selected ${kind}${overBudget}` };
}
