import {
  type LlmClient,
  type ModelLease,
  type ModelRole,
  type ModelRouter,
  type RouterEvent,
  type StrategyMode,
  isLlmError,
} from '@localpilot/llm';
import type { HandoffPacket } from '@localpilot/protocol';
import type { ToolConfig } from '../config.js';
import type { PolicyMode } from '../policy/policy.js';
import { newSessionId, type SessionLog, MemorySessionLog } from '../session/session-log.js';
import type { Approver } from '../tools/executor.js';
import { DEFAULT_TOOLS } from '../tools/index.js';
import type { Tool } from '../tools/types.js';
import { ChangeSet, unifiedDiff } from '../workspace/change-set.js';
import type { Workspace } from '../workspace/workspace.js';
import { HandoffTracker, buildHandoff, parsePlan, readExcerpts, renderHandoff } from './handoff.js';
import { type AgentEvent, type AgentRunResult, runAgent } from './loop.js';

export type PipelineEvent =
  | AgentEvent
  | { type: 'phase'; role: ModelRole; model: string; shared: boolean; fallbackFrom?: string }
  | { type: 'router'; event: RouterEvent }
  | { type: 'handoff'; packet: HandoffPacket; tokens: number };

export interface PipelineOptions {
  client: LlmClient;
  router: ModelRouter;
  workspace: Workspace;
  task: string;
  mode?: PolicyMode | (() => PolicyMode);
  approve?: Approver;
  maxSteps?: number;
  verifyCommands?: readonly string[];
  config?: Partial<ToolConfig>;
  changes?: ChangeSet;
  signal?: AbortSignal;
  onEvent?: (event: PipelineEvent) => void;
  log?: SessionLog;
  /** Skip the planner / reviewer phases even when their models differ. */
  usePlanner?: boolean;
  useReviewer?: boolean;
  temperature?: number;
  strategy?: StrategyMode;
  /** Pauses between retries when the model server is unreachable (tests pass `[]`). */
  retryDelaysMs?: readonly number[];
  /** Tools added to the defaults (e.g. semantic_search when an embedding index exists). */
  extraTools?: readonly Tool[];
}

export interface PipelineResult extends AgentRunResult {
  phases: { role: ModelRole; model: string; steps: number }[];
  handoffs: HandoffPacket[];
  review?: { approved: boolean; text: string };
}

const READ_ONLY_TOOLS = DEFAULT_TOOLS.filter((t) => t.effect === 'read');

const PLANNER_INSTRUCTIONS = [
  'ROLE: planner. You cannot edit files or run commands.',
  'Explore with read_file / grep_search / list_dir (at most 6 calls), then give the final answer as a numbered plan of at most 6 concrete steps.',
  'Each step names the file and function to change and what to do. Do not write code.',
].join('\n');

const REVIEWER_INSTRUCTIONS = [
  'ROLE: reviewer. You cannot edit files. Check the changes against the task and plan; read the changed code if the diff is unclear.',
  'Final answer: the single word APPROVE if the task is correctly done, otherwise "ISSUES:" followed by a numbered list of concrete problems (file, what is wrong, how to fix).',
].join('\n');

const MEMORY_ERROR = /memory|failed to load|runner|oom|cuda|alloc/i;

/**
 * Role-phased run: planner -> coder -> reviewer (-> coder once if the reviewer finds problems).
 * Models only change at phase boundaries; each phase receives a {@link HandoffPacket} built from
 * the agent's own state, never the previous model's chat. When every role uses the same model the
 * extra phases are skipped and this is a plain single-agent run.
 */
export async function runPipeline(opts: PipelineOptions): Promise<PipelineResult> {
  const log = opts.log ?? new MemorySessionLog(newSessionId());
  const emit = (e: PipelineEvent) => {
    // Raw model text is logged once per call by the loop ('prompt' / 'response'), not per token.
    if (e.type !== 'model_delta')
      log.append(
        'event',
        e.type === 'tool_result'
          ? {
              ...e,
              execution: undefined,
              tool: e.execution.tool,
              ok: e.execution.result.ok,
              output: e.execution.result.output.slice(0, 4000),
            }
          : e,
      );
    opts.onEvent?.(e);
  };
  const unsubscribe = opts.router.subscribe((event) => emit({ type: 'router', event }));
  const extraTools = opts.extraTools ?? [];
  const changes = opts.changes ?? new ChangeSet();
  const tracker = new HandoffTracker();
  const handoffs: HandoffPacket[] = [];
  const phases: PipelineResult['phases'] = [];
  const track = (e: AgentEvent) => {
    tracker.observe(e);
    emit(e);
  };

  const common = {
    client: opts.client,
    workspace: opts.workspace,
    ...(opts.mode ? { mode: opts.mode } : {}),
    ...(opts.approve ? { approve: opts.approve } : {}),
    ...(opts.config ? { config: opts.config } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
    ...(opts.temperature === undefined ? {} : { temperature: opts.temperature }),
    ...(opts.strategy ? { strategy: opts.strategy } : {}),
    changes,
    log,
    ...(opts.retryDelaysMs ? { retryDelaysMs: opts.retryDelaysMs } : {}),
    onEvent: track,
  };

  /** One role phase, with one retry on a smaller model if the model fails to load or run. */
  const runPhase = async (
    role: ModelRole,
    task: string,
    extra: {
      maxSteps: number;
      readOnly?: boolean;
      roleInstructions?: string;
      verify?: readonly string[];
    },
  ): Promise<AgentRunResult> => {
    for (let attempt = 0; ; attempt++) {
      let lease: ModelLease;
      try {
        lease = await opts.router.acquire(role, opts.signal);
      } catch (err) {
        if (isLlmError(err, 'aborted') || opts.signal?.aborted) {
          return emptyResult(changes, 'aborted', 'Stopped by the user.', 'stopped');
        }
        return emptyResult(
          changes,
          'aborted',
          err instanceof Error ? err.message : String(err),
          'model_error',
        );
      }
      emit({
        type: 'phase',
        role,
        model: lease.model,
        shared: lease.shared,
        ...(lease.fallbackFrom ? { fallbackFrom: lease.fallbackFrom } : {}),
      });
      try {
        const result = await runAgent({
          ...common,
          model: lease.model,
          numCtx: lease.numCtx,
          task,
          maxSteps: extra.maxSteps,
          verifyCommands: extra.verify ?? opts.verifyCommands,
          tools: extra.readOnly
            ? [...READ_ONLY_TOOLS, ...extraTools]
            : [...DEFAULT_TOOLS, ...extraTools],
          ...(extra.roleInstructions ? { roleInstructions: extra.roleInstructions } : {}),
        });
        phases.push({ role, model: lease.model, steps: result.steps });
        if (result.reason === 'model_error' && MEMORY_ERROR.test(result.message) && attempt === 0) {
          opts.router.reportFailure(lease.model);
          continue; // retry once: the router now skips this model
        }
        return result;
      } finally {
        lease.release();
      }
    }
  };

  try {
    const usePlanner = opts.usePlanner ?? true;
    const useReviewer = opts.useReviewer ?? true;
    const multi = !opts.router.singleModel;

    // Single-model mode: no handoffs, no swaps.
    if (!multi || (!usePlanner && !useReviewer)) {
      const r = await runPhase('coder', opts.task, { maxSteps: opts.maxSteps ?? 25 });
      return finish(r, phases, handoffs);
    }

    let plan = parsePlan('');
    let coderTask = opts.task;

    if (usePlanner) {
      const planned = await runPhase('planner', `Plan this task: ${opts.task}`, {
        maxSteps: 8,
        readOnly: true,
        roleInstructions: PLANNER_INSTRUCTIONS,
        verify: [],
      });
      if (planned.status === 'aborted' && planned.reason === 'stopped')
        return finish(planned, phases, handoffs);
      plan = planned.status === 'done' ? parsePlan(planned.message) : [];
      const packet = await buildHandoff({
        from: 'planner',
        to: 'coder',
        task: opts.task,
        plan,
        tracker,
        workspace: opts.workspace,
      });
      coderTask = await emitHandoff(packet);
    }

    const coded = await runPhase('coder', coderTask, { maxSteps: opts.maxSteps ?? 25 });
    if (coded.status === 'aborted' || coded.changedFiles.length === 0 || !useReviewer) {
      return finish(coded, phases, handoffs);
    }

    // Review the batch of edits once.
    const diff = await diffOf(changes, coded.changedFiles);
    const forReviewer = await buildHandoff({
      from: 'coder',
      to: 'reviewer',
      task: opts.task,
      plan: plan.map((s) => ({ ...s, status: 'done' as const })),
      tracker,
      workspace: opts.workspace,
    });
    const reviewTask = `${await emitHandoff(forReviewer)}\n\nDiff of the changes:\n${diff}`;
    const reviewed = await runPhase('reviewer', reviewTask, {
      maxSteps: 6,
      readOnly: true,
      roleInstructions: REVIEWER_INSTRUCTIONS,
      verify: [],
    });
    const verdict = parseVerdict(reviewed);
    if (verdict.approved)
      return finish({ ...coded, steps: coded.steps }, phases, handoffs, verdict);

    // One fix round on the coder with the reviewer's issues.
    const back = await buildHandoff({
      from: 'reviewer',
      to: 'coder',
      task: opts.task,
      plan,
      tracker,
      workspace: opts.workspace,
      extraErrors: verdict.text
        .split('\n')
        .filter((l) => l.trim() !== '')
        .slice(0, 5),
      nextInstruction:
        'Fix the reviewer issues listed under Open errors, then give the final answer.',
    });
    const fixTask = `${await emitHandoff(back)}\n\nRelevant code:\n${await readExcerpts(opts.workspace, back)}`;
    const fixed = await runPhase('coder', fixTask, { maxSteps: Math.min(12, opts.maxSteps ?? 25) });
    return finish(fixed, phases, handoffs, verdict);

    async function emitHandoff(packet: HandoffPacket): Promise<string> {
      const rendered = renderHandoff(packet);
      handoffs.push(rendered.packet);
      log.append('handoff', rendered.packet);
      emit({ type: 'handoff', packet: rendered.packet, tokens: rendered.tokens });
      const excerpts = await readExcerpts(opts.workspace, rendered.packet);
      return excerpts ? `${rendered.text}\n\nRelevant code:\n${excerpts}` : rendered.text;
    }
  } finally {
    unsubscribe();
    await log.flush();
  }

  function finish(
    r: AgentRunResult,
    ph: PipelineResult['phases'],
    h: HandoffPacket[],
    review?: { approved: boolean; text: string },
  ): PipelineResult {
    return {
      ...r,
      changedFiles: [...new Set([...r.changedFiles, ...tracker.touched.keys()])].sort(),
      phases: ph,
      handoffs: h,
      ...(review ? { review } : {}),
    };
  }
}

function emptyResult(
  changes: ChangeSet,
  status: 'aborted',
  message: string,
  reason: 'stopped' | 'model_error',
): AgentRunResult {
  return {
    status,
    reason,
    message,
    steps: 0,
    verified: null,
    changedFiles: [],
    changes,
    model: '',
    repairs: 0,
    toolCalls: 0,
  };
}

export function parseVerdict(r: AgentRunResult): { approved: boolean; text: string } {
  if (r.status !== 'done')
    return { approved: true, text: 'Reviewer did not finish; changes left for human review.' };
  const text = r.message.trim();
  const approved = /^\W*approve/i.test(text) && !/^\W*issues?\b/i.test(text);
  return { approved, text: text.replace(/^\W*issues?:?\s*/i, '') };
}

async function diffOf(changes: ChangeSet, files: readonly string[]): Promise<string> {
  const parts: string[] = [];
  for (const f of files) {
    const d = changes.pendingDiff(f);
    if (d) parts.push(d);
  }
  if (parts.length === 0) {
    // Not in the review list (auto / ask-always modes): rebuild from the snapshots.
    const snaps = changes.snapshots().filter((s) => files.includes(s.relPath));
    for (const s of snaps) parts.push(unifiedDiff(s.relPath, s.before, s.after));
  }
  const all = parts.join('\n');
  return all.length > 6000
    ? `${all.slice(0, 6000)}\n[diff truncated]`
    : all || '(no textual diff available)';
}
