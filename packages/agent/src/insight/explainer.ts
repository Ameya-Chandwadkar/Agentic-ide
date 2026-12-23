import os from 'node:os';
import { type ChatMessage, type LlmClient, collectChat, toModelJsonSchema } from '@localpilot/llm';
import { type InsightEntry, type InsightLocation, InsightModelOutput } from '@localpilot/protocol';
import type { z } from 'zod';
import type { PipelineEvent } from '../agent/pipeline.js';

/** A model slot for one explanation; released right after so the router may evict it. */
export interface ExplainerLease {
  model: string;
  numCtx: number;
  release(): void;
}

export interface ExplainerOptions {
  client: LlmClient;
  acquire: (signal: AbortSignal) => Promise<ExplainerLease>;
  onInsight: (entry: InsightEntry) => void;
  /** Notices such as "paused: low memory". */
  onNotice?: (message: string) => void;
  /** Quiet period used to merge a burst of events into one explanation. Default 800 ms. */
  debounceMs?: number;
  /** At most one model call per this interval (spec: 3 s). */
  minIntervalMs?: number;
  /** Give up on a model call after this long and use the fallback text. Default 25 s. */
  timeoutMs?: number;
  /** Also explain pure reads. Default false. */
  verbose?: boolean;
  /** Pause automatically when free RAM drops below this. Default 300 MB. */
  minFreeRamBytes?: number;
  freeMem?: () => number;
  now?: () => number;
  /** CPU threads for generation; default half of the logical cores (low priority). */
  numThread?: number;
}

interface WorkItem {
  trigger: string;
  step: number;
  /** Primary file and diff, for edits. */
  path?: string;
  diff?: string;
  ranges: { start: number; end: number }[];
  /** Free-form description (commands, verification failures). */
  note?: string;
  thought: string;
  planStep: string;
}

const SYSTEM_PROMPT = [
  'You explain a code change to a developer who is watching an AI agent work.',
  'Reply with one JSON object: {"where":[{"path","start_line","end_line"}],"what":"","how":"","why":""}.',
  "what = what changed. how = the concrete mechanism, naming the actual functions, types or calls involved. why = the reason, using the plan step or the agent's thought.",
  'Each field is at most two short sentences of plain technical language. No filler, no praise, no restating the diff line by line.',
].join('\n');

const OutputSchema = toModelJsonSchema(InsightModelOutput as unknown as z.ZodType);
const short = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * Optional read-only observer that turns the agent's event stream into what/how/why/where notes.
 * It owns its queue and runs entirely in the background: `push` is synchronous and cheap, model
 * calls are rate-limited, stale work is dropped, and any failure or slowness degrades to a
 * deterministic explanation. The agent loop never waits on it.
 */
export class Explainer {
  private enabled = true;
  private queue: WorkItem[] = [];
  private timer: NodeJS.Timeout | undefined;
  private running: AbortController | undefined;
  private lastStart = 0;
  private lastPush = 0;
  private nextId = 1;
  private thought = '';
  private planStep = '';
  private stopped = false;
  private readonly debounceMs: number;
  private readonly minIntervalMs: number;
  private readonly now: () => number;
  droppedStale = 0;

  constructor(private readonly opts: ExplainerOptions) {
    this.debounceMs = opts.debounceMs ?? 800;
    this.minIntervalMs = opts.minIntervalMs ?? 3000;
    this.now = opts.now ?? Date.now;
  }

  setEnabled(on: boolean): void {
    this.enabled = on;
    if (!on) this.clear();
  }

  get isEnabled(): boolean {
    return this.enabled && !this.stopped;
  }

  /** Feed every pipeline event here. Never throws, never blocks. */
  push(event: PipelineEvent): void {
    if (!this.isEnabled) return;
    try {
      this.observe(event);
    } catch {
      /* the explainer must never affect the agent */
    }
  }

  /** "Explain" on a diff hunk or tool card: runs immediately, bypassing the rate limit. */
  async explainOnDemand(input: {
    path?: string;
    diff?: string;
    note?: string;
    line?: number;
  }): Promise<InsightEntry> {
    const item: WorkItem = {
      trigger: 'on_demand',
      step: 0,
      ...(input.path ? { path: input.path } : {}),
      ...(input.diff ? { diff: input.diff } : {}),
      ...(input.note ? { note: input.note } : {}),
      ranges: input.line ? [{ start: input.line, end: input.line }] : [],
      thought: this.thought,
      planStep: this.planStep,
    };
    const entry = await this.explain([item], 'on_demand', new AbortController().signal);
    this.opts.onInsight(entry);
    return entry;
  }

  stop(): void {
    this.stopped = true;
    this.clear();
  }

  private clear(): void {
    this.queue = [];
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.running?.abort();
  }

  private observe(e: PipelineEvent): void {
    switch (e.type) {
      case 'thought':
        this.thought = short(e.text, 240);
        return;
      case 'handoff':
        this.planStep = short(
          e.packet.plan.find((s) => s.status !== 'done')?.text ?? e.packet.goal,
          200,
        );
        return;
      case 'diff_proposed':
        this.enqueue({
          trigger: 'diff_proposed',
          step: e.step,
          path: e.relPath,
          diff: e.diff,
          ranges: e.lineRanges,
          thought: this.thought,
          planStep: this.planStep,
        });
        return;
      case 'verify':
        if (!e.ok) {
          this.enqueue({
            trigger: 'verify',
            step: e.step,
            note: `Check \`${e.command}\` failed:\n${short(e.output.split('\n').slice(-8).join('\n'), 600)}`,
            ranges: [],
            thought: this.thought,
            planStep: this.planStep,
          });
        }
        return;
      case 'tool_result': {
        const tool = e.execution.tool;
        const isCommand = tool === 'run_terminal_command';
        const isRead = !isCommand && tool !== 'edit_diff' && tool !== 'write_file';
        if (isRead && !this.opts.verbose) return;
        if (!isCommand && !isRead) return; // edits are covered by diff_proposed
        this.enqueue({
          trigger: isCommand ? 'command' : 'read',
          step: e.step,
          note: `${tool} ${short(JSON.stringify(e.execution.args), 160)} -> ${e.execution.result.ok ? 'ok' : 'failed'}: ${short(e.execution.result.output, 300)}`,
          ranges: [],
          thought: this.thought,
          planStep: this.planStep,
        });
        return;
      }
      default:
        return;
    }
  }

  private enqueue(item: WorkItem): void {
    this.lastPush = this.now();
    // Coalesce: a newer edit of the same file replaces the queued one.
    if (item.path !== undefined) {
      const same = this.queue.findIndex((q) => q.path === item.path && q.trigger === item.trigger);
      if (same >= 0) {
        this.queue[same] = item;
        this.schedule();
        return;
      }
    }
    this.queue.push(item);
    // Drop stale: only the newest few items are worth explaining once the loop has moved on.
    if (this.queue.length > 3) {
      const drop = this.queue.length - 3;
      this.queue.splice(0, drop);
      this.droppedStale += drop;
    }
    if (this.queue.length >= 2) this.running?.abort(); // a stale in-flight call is replaced by newer work
    this.schedule();
  }

  private schedule(): void {
    if (this.timer || this.running || this.queue.length === 0) return;
    const wait = Math.max(
      this.debounceMs - (this.now() - this.lastPush),
      this.minIntervalMs - (this.now() - this.lastStart),
      0,
    );
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.drain();
    }, wait);
    this.timer.unref?.();
  }

  private async drain(): Promise<void> {
    if (!this.isEnabled || this.running || this.queue.length === 0) return;
    const freeMem = (this.opts.freeMem ?? os.freemem)();
    if (freeMem < (this.opts.minFreeRamBytes ?? 300 * 1024 ** 2)) {
      this.opts.onNotice?.(
        'Insight paused: free memory is low. Turn it back on once memory frees up.',
      );
      this.enabled = false;
      this.queue = [];
      return;
    }
    const batch = this.queue.splice(0, this.queue.length);
    const controller = new AbortController();
    this.running = controller;
    this.lastStart = this.now();
    try {
      const entry = await this.explain(batch, 'model', controller.signal);
      if (controller.signal.aborted) this.droppedStale++;
      else this.opts.onInsight(entry);
    } catch {
      /* explain() never rejects except on programmer error */
    } finally {
      this.running = undefined;
      this.schedule();
    }
  }

  /** Builds the entry: asks the model, falls back to text derived from the diff. */
  private async explain(
    batch: WorkItem[],
    source: 'model' | 'on_demand',
    outer: AbortSignal,
  ): Promise<InsightEntry> {
    const primary = batch.at(-1) ?? batch[0];
    if (!primary) throw new Error('empty batch');
    const fallback = this.fallbackEntry(
      batch,
      primary,
      source === 'on_demand' ? 'on_demand' : 'fallback',
    );
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), this.opts.timeoutMs ?? 25_000);
    timer.unref?.();
    const signal = AbortSignal.any([outer, timeout.signal]);
    let lease: ExplainerLease | undefined;
    try {
      lease = await this.opts.acquire(signal);
      const messages: ChatMessage[] = [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: this.buildPrompt(batch) },
      ];
      const reply = await collectChat(
        this.opts.client.chat({
          model: lease.model,
          messages,
          format: OutputSchema,
          options: {
            temperature: 0.1,
            numCtx: Math.min(lease.numCtx, 4096),
            numPredict: 320,
            numThread: this.opts.numThread ?? Math.max(1, Math.floor(os.cpus().length / 2)),
          },
          keepAlive: '10m',
          signal,
        }),
      );
      const parsed = InsightModelOutput.safeParse(JSON.parse(reply.content));
      if (!parsed.success) return fallback;
      const out = parsed.data;
      return {
        ...fallback,
        ...out,
        where: out.where.length > 0 ? out.where : fallback.where,
        source,
        model: lease.model,
      };
    } catch {
      return fallback;
    } finally {
      clearTimeout(timer);
      lease?.release();
    }
  }

  private buildPrompt(batch: WorkItem[]): string {
    const parts: string[] = [];
    const last = batch.at(-1);
    if (last?.planStep) parts.push(`Current plan step: ${last.planStep}`);
    if (last?.thought) parts.push(`Agent's thought: ${last.thought}`);
    for (const item of batch.slice(-2)) {
      if (item.path) parts.push(`File: ${item.path}`);
      if (item.diff) parts.push(`Diff:\n${hunkOnly(item.diff, 3500)}`);
      if (item.note) parts.push(item.note);
    }
    // ~1.5k tokens hard cap.
    return short(parts.join('\n\n'), 6000);
  }

  private fallbackEntry(
    batch: WorkItem[],
    primary: WorkItem,
    source: InsightEntry['source'],
  ): InsightEntry {
    const where: InsightLocation[] = [];
    for (const item of batch) {
      if (!item.path) continue;
      const r = item.ranges[0];
      where.push({ path: item.path, ...(r ? { start_line: r.start, end_line: r.end } : {}) });
    }
    let what: string;
    let how: string;
    if (primary.path && primary.diff) {
      const plus = (primary.diff.match(/^\+(?!\+\+)/gm) ?? []).length;
      const minus = (primary.diff.match(/^-(?!--)/gm) ?? []).length;
      what = `Changed ${primary.path} (+${plus} -${minus} lines).`;
      const firstAdded = primary.diff
        .split('\n')
        .find((l) => l.startsWith('+') && !l.startsWith('+++') && l.trim() !== '+');
      how = firstAdded
        ? `New code: ${short(firstAdded.slice(1).trim(), 140)}`
        : 'Removes code without adding new lines.';
    } else {
      what = short((primary.note ?? 'Agent activity').split('\n')[0] ?? '', 200);
      how = 'Details are in the tool output.';
    }
    const why = primary.planStep || primary.thought || 'No stated reason.';
    return {
      id: this.nextId++,
      at: new Date(this.now()).toISOString(),
      source,
      trigger: primary.trigger,
      step: primary.step,
      where: where.slice(0, 4),
      what,
      how,
      why: short(why, 240),
    };
  }
}

/** The diff without file headers, capped. */
function hunkOnly(diff: string, max: number): string {
  const body = diff
    .split('\n')
    .filter(
      (l) =>
        !l.startsWith('Index:') &&
        !l.startsWith('====') &&
        !l.startsWith('---') &&
        !l.startsWith('+++'),
    )
    .join('\n');
  return short(body, max);
}
