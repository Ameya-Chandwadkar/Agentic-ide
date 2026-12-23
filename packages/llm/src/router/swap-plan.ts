import type { RunningModel } from '../types.js';

/** Models above this size count as "large": at most one may be resident (spec: one big model + a small one). */
export const LARGE_MODEL_BYTES = 4 * 1024 ** 3;

export interface SwapPlanInput {
  running: readonly RunningModel[];
  target: { name: string; sizeBytes: number };
  /** Models in use right now (held by a lease): never unloaded. */
  pinned: ReadonlySet<string>;
  budgetBytes: number;
  /** Last-use time per model; models never seen count as oldest. */
  lastUsed: ReadonlyMap<string, number>;
}

export type SwapPlan =
  | { ok: true; unload: string[]; resultingBytes: number }
  | { ok: false; reason: string; unload: string[] };

const GB = 1024 ** 3;
const gb = (n: number) => `${(n / GB).toFixed(1)} GB`;

/**
 * Decides which resident models to unload (least recently used first, never pinned ones) so that
 * `target` fits the RAM budget and the "one large model at a time" rule. Pure: no I/O.
 */
export function planSwap(input: SwapPlanInput): SwapPlan {
  const { running, target, pinned, budgetBytes, lastUsed } = input;
  if (target.sizeBytes > budgetBytes) {
    return {
      ok: false,
      unload: [],
      reason: `${target.name} (${gb(target.sizeBytes)}) is larger than the ${gb(budgetBytes)} memory budget`,
    };
  }

  const resident = running.filter((m) => m.name !== target.name);
  const evictable = resident
    .filter((m) => !pinned.has(m.name))
    .sort((a, b) => (lastUsed.get(a.name) ?? 0) - (lastUsed.get(b.name) ?? 0));
  const unload: string[] = [];
  let used = resident.reduce((n, m) => n + m.sizeBytes, 0);
  let largeResident = resident.filter((m) => m.sizeBytes > LARGE_MODEL_BYTES);
  const targetIsLarge = target.sizeBytes > LARGE_MODEL_BYTES;

  const evict = (m: RunningModel) => {
    unload.push(m.name);
    used -= m.sizeBytes;
    largeResident = largeResident.filter((x) => x.name !== m.name);
  };

  // Rule 1: only one large model at a time.
  if (targetIsLarge) {
    for (const m of evictable.filter((x) => x.sizeBytes > LARGE_MODEL_BYTES)) evict(m);
    if (largeResident.length > 0) {
      return {
        ok: false,
        unload,
        reason: `${largeResident.map((m) => m.name).join(', ')} is in use and is a large model; only one large model may be loaded`,
      };
    }
  }
  // Rule 2: stay inside the memory budget.
  for (const m of evictable) {
    if (used + target.sizeBytes <= budgetBytes) break;
    if (!unload.includes(m.name)) evict(m);
  }
  if (used + target.sizeBytes > budgetBytes) {
    return {
      ok: false,
      unload,
      reason: `loading ${target.name} (${gb(target.sizeBytes)}) would exceed the ${gb(budgetBytes)} budget with ${gb(used)} in use by models that are busy`,
    };
  }
  return { ok: true, unload, resultingBytes: used + target.sizeBytes };
}
