import { LlmError, isLlmError } from '../errors.js';
import { isEmbeddingModel, modelBudgetForMemory } from '../model-select.js';
import {
  type LlmClient,
  type ModelControl,
  type ModelInfo,
  type RunningModel,
  isModelControl,
} from '../types.js';
import { planSwap } from './swap-plan.js';

export const MODEL_ROLES = ['planner', 'coder', 'reviewer', 'explainer'] as const;
export type ModelRole = (typeof MODEL_ROLES)[number];

export interface RoleConfig {
  model: string;
  /** Cap on `num_ctx` for this role. Defaults: 8192 (large roles), 4096 (explainer). */
  numCtx?: number;
  /** Tried in order if `model` is missing, too big or fails to load. */
  fallbacks?: readonly string[];
}

export type RoleMap = Partial<Record<ModelRole, string | RoleConfig>>;

export type RouterEvent =
  | {
      type: 'model_swap';
      phase: 'start' | 'done';
      role: ModelRole;
      model: string;
      unloaded: string[];
      ms?: number;
    }
  | { type: 'model_fallback'; role: ModelRole; wanted: string; using: string; reason: string }
  | { type: 'model_shared'; role: ModelRole; model: string; reason: string };

export interface ModelRouterOptions {
  client: LlmClient;
  /** Defaults to `client` when it can load/unload models (Ollama). Without it nothing is swapped. */
  control?: ModelControl;
  roles: RoleMap;
  /** Weight budget. Default: half of this machine's RAM, at most 10 GB. */
  budgetBytes?: number;
  /** How long a loaded model stays resident. Default `10m`. */
  keepAlive?: string;
  /** How long to wait for `/api/ps` to reflect a load/unload. Default 15 s. */
  settleTimeoutMs?: number;
  onEvent?: (event: RouterEvent) => void;
  now?: () => number;
}

export interface ModelLease {
  role: ModelRole;
  model: string;
  numCtx: number;
  /** True when the role runs on a model another role is already using (no swap happened). */
  shared: boolean;
  /** Set when the configured model could not be used. */
  fallbackFrom?: string;
  release(): void;
}

const DEFAULT_NUM_CTX: Record<ModelRole, number> = {
  planner: 8192,
  coder: 8192,
  reviewer: 8192,
  explainer: 4096,
};

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function normalize(
  role: ModelRole,
  v: string | RoleConfig,
): Required<Omit<RoleConfig, 'fallbacks'>> & { fallbacks: readonly string[] } {
  const cfg: RoleConfig = typeof v === 'string' ? { model: v } : v;
  return {
    model: cfg.model,
    numCtx: cfg.numCtx ?? DEFAULT_NUM_CTX[role],
    fallbacks: cfg.fallbacks ?? [],
  };
}

const sameModel = (a: string, b: string) =>
  a === b || a.replace(/:latest$/, '') === b.replace(/:latest$/, '');

/**
 * Maps roles (planner / coder / reviewer / explainer) to models and keeps memory in budget:
 * before a model is used it checks `/api/ps`, unloads least-recently-used idle models first, then
 * loads the target. Models held by a lease are never evicted; the explainer shares a busy model
 * instead of evicting it. Missing, oversized or unloadable models fall back to smaller ones.
 */
export class ModelRouter {
  private readonly control: ModelControl | undefined;
  private readonly budget: number;
  private readonly keepAlive: string;
  private readonly now: () => number;
  private readonly refs = new Map<string, number>();
  private readonly lastUsed = new Map<string, number>();
  private readonly broken = new Set<string>();
  private roles: RoleMap;
  private readonly listeners = new Set<(event: RouterEvent) => void>();
  /** Serialises swaps so two roles never race on memory. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly opts: ModelRouterOptions) {
    this.control = opts.control ?? (isModelControl(opts.client) ? opts.client : undefined);
    this.budget = opts.budgetBytes ?? modelBudgetForMemory();
    this.keepAlive = opts.keepAlive ?? '10m';
    this.now = opts.now ?? Date.now;
    this.roles = opts.roles;
    if (opts.onEvent) this.listeners.add(opts.onEvent);
  }

  /** Subscribes to swap / fallback events; returns an unsubscribe function. */
  subscribe(listener: (event: RouterEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: RouterEvent): void {
    for (const l of this.listeners) l(event);
  }

  get budgetBytes(): number {
    return this.budget;
  }

  /** Replaces the role -> model mapping (settings change). Takes effect on the next `acquire`. */
  setRoles(roles: RoleMap): void {
    this.roles = roles;
    this.broken.clear();
  }

  /** The model each role would use if it is installed, for display. */
  configuredModel(role: ModelRole): string | undefined {
    const v = this.roles[role];
    return v === undefined ? undefined : normalize(role, v).model;
  }

  /** True when every configured role resolves to the same model (no swapping ever needed). */
  get singleModel(): boolean {
    const names = new Set(
      MODEL_ROLES.filter((r) => r !== 'explainer')
        .map((r) => this.configuredModel(r))
        .filter((m): m is string => m !== undefined),
    );
    return names.size <= 1;
  }

  /** Marks a model as unusable (e.g. a chat request failed with an out-of-memory error). */
  reportFailure(model: string): void {
    this.broken.add(model);
  }

  async acquire(role: ModelRole, signal?: AbortSignal): Promise<ModelLease> {
    const run = this.queue.then(() => this.doAcquire(role, signal));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async doAcquire(role: ModelRole, signal?: AbortSignal): Promise<ModelLease> {
    const configured = this.roles[role] ?? this.roles.coder;
    if (configured === undefined) {
      throw new LlmError('model_not_found', `No model is configured for the "${role}" role.`);
    }
    const cfg = normalize(role, configured);
    const installed = await this.opts.client.listModels(signal);
    const byName = (n: string): ModelInfo | undefined =>
      installed.find((m) => sameModel(m.name, n));

    const wanted = byName(cfg.model);
    const candidates: ModelInfo[] = [];
    const push = (m: ModelInfo | undefined) => {
      if (m && !candidates.some((c) => c.name === m.name) && !this.broken.has(m.name)) {
        candidates.push(m);
      }
    };
    push(wanted);
    for (const f of cfg.fallbacks) push(byName(f));
    // Last resort: any smaller installed chat model, biggest first.
    const wantedSize = wanted?.sizeBytes ?? Number.POSITIVE_INFINITY;
    installed
      .filter((m) => !isEmbeddingModel(m.name) && (m.sizeBytes ?? 0) < wantedSize)
      .sort((a, b) => (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0))
      .forEach(push);

    const failures: string[] = [];
    if (!wanted) failures.push(`${cfg.model} is not installed (run \`ollama pull ${cfg.model}\`)`);

    for (const model of candidates) {
      const size = model.sizeBytes ?? 0;
      const lease = (shared: boolean): ModelLease =>
        this.lease(role, model.name, cfg.numCtx, shared, cfg.model);

      if (this.control === undefined)
        return this.emitFallback(role, cfg.model, lease(false), failures);

      const running = await this.control.ps(signal);
      if (running.some((m) => sameModel(m.name, model.name))) {
        return this.emitFallback(role, cfg.model, lease(this.isHeld(model.name)), failures);
      }

      const plan = planSwap({
        running,
        target: { name: model.name, sizeBytes: size },
        pinned: this.pinnedModels(),
        budgetBytes: this.budget,
        lastUsed: this.lastUsed,
      });

      if (!plan.ok) {
        failures.push(plan.reason);
        if (role === 'explainer') {
          const busy = running.find((m) => this.isHeld(m.name));
          if (busy) {
            this.emit({
              type: 'model_shared',
              role,
              model: busy.name,
              reason: plan.reason,
            });
            return this.lease(role, busy.name, cfg.numCtx, true, undefined);
          }
        }
        continue;
      }

      const started = this.now();
      this.emit({
        type: 'model_swap',
        phase: 'start',
        role,
        model: model.name,
        unloaded: plan.unload,
      });
      try {
        for (const name of plan.unload) await this.control.unload(name, signal);
        if (plan.unload.length > 0)
          await this.waitFor(signal, (r) => plan.unload.every((u) => !r.some((m) => m.name === u)));
        await this.control.preload(model.name, this.keepAlive, signal);
        await this.waitFor(signal, (r) => r.some((m) => sameModel(m.name, model.name)));
      } catch (err) {
        if (isLlmError(err, 'aborted') || signal?.aborted) throw err;
        this.broken.add(model.name);
        failures.push(
          `${model.name} failed to load: ${err instanceof Error ? err.message : String(err)}`,
        );
        continue;
      }
      this.emit({
        type: 'model_swap',
        phase: 'done',
        role,
        model: model.name,
        unloaded: plan.unload,
        ms: this.now() - started,
      });
      return this.emitFallback(role, cfg.model, lease(false), failures);
    }

    throw new LlmError(
      'model_not_found',
      `No model could be loaded for the "${role}" role. ${failures.join('; ')}.`,
    );
  }

  private emitFallback(
    role: ModelRole,
    wanted: string,
    lease: ModelLease,
    failures: readonly string[],
  ): ModelLease {
    if (!sameModel(lease.model, wanted)) {
      this.emit({
        type: 'model_fallback',
        role,
        wanted,
        using: lease.model,
        reason: failures.join('; ') || 'unavailable',
      });
      return { ...lease, fallbackFrom: wanted };
    }
    return lease;
  }

  private lease(
    role: ModelRole,
    model: string,
    numCtx: number,
    shared: boolean,
    wanted: string | undefined,
  ): ModelLease {
    this.refs.set(model, (this.refs.get(model) ?? 0) + 1);
    this.lastUsed.set(model, this.now());
    let released = false;
    return {
      role,
      model,
      numCtx,
      shared,
      ...(wanted !== undefined && !sameModel(wanted, model) ? { fallbackFrom: wanted } : {}),
      release: () => {
        if (released) return;
        released = true;
        const n = (this.refs.get(model) ?? 1) - 1;
        if (n <= 0) this.refs.delete(model);
        else this.refs.set(model, n);
        this.lastUsed.set(model, this.now());
      },
    };
  }

  private isHeld(model: string): boolean {
    for (const [name, n] of this.refs) if (n > 0 && sameModel(name, model)) return true;
    return false;
  }

  private pinnedModels(): Set<string> {
    return new Set([...this.refs].filter(([, n]) => n > 0).map(([name]) => name));
  }

  private async waitFor(
    signal: AbortSignal | undefined,
    done: (running: RunningModel[]) => boolean,
  ): Promise<void> {
    const control = this.control;
    if (!control) return;
    const deadline = this.now() + (this.opts.settleTimeoutMs ?? 15_000);
    for (;;) {
      if (done(await control.ps(signal))) return;
      if (this.now() > deadline) {
        throw new LlmError(
          'timeout',
          'The model server did not report the expected loaded models in time.',
        );
      }
      await sleep(150);
    }
  }
}
