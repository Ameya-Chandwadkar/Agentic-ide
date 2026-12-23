import {
  type ChatDelta,
  type ChatMessage,
  type LlmClient,
  type RepairEvent,
  type StrategyMode,
  createToolCallStrategy,
  isLlmError,
  runToolCallTurn,
} from '@localpilot/llm';
import { type ToolConfig, resolveToolConfig } from '../config.js';
import { buildRepoMap } from '../context/repo-map.js';
import { OBSERVATION_PREFIX, compactMessages, messagesTokens } from '../context/context.js';
import type { SessionLog } from '../session/session-log.js';
import { DEFAULT_POLICY_MODE, type PolicyMode } from '../policy/policy.js';
import {
  type ApprovalRequest,
  type Approver,
  type ToolExecution,
  ToolExecutor,
} from '../tools/executor.js';
import { DEFAULT_TOOLS } from '../tools/index.js';
import type { Tool } from '../tools/types.js';
import { ChangeSet, unifiedDiff } from '../workspace/change-set.js';
import { changedRanges, type LineRange } from '../tools/edit-diff.js';
import type { Workspace } from '../workspace/workspace.js';
import { buildSystemPrompt } from './prompt.js';
import { detectVerifyCommands } from './verify.js';

export const DEFAULT_MAX_STEPS = 25;
export const DEFAULT_NUM_CTX = 8192;
/** Identical tool calls tolerated within the recent window before the agent is told to stop. */
const REPEAT_WARN_AT = 3;
const REPEAT_WINDOW = 8;
const REPEAT_ABORT_STRIKES = 3;
const MAX_INVALID_TURNS_IN_A_ROW = 2;

export type AgentState = 'PLAN' | 'ACT' | 'OBSERVE' | 'VERIFY' | 'DONE' | 'ABORT';

export type AbortReason =
  'stopped' | 'max_steps' | 'repeated_action' | 'invalid_model_output' | 'model_error';

export type AgentEvent =
  | { type: 'state'; state: AgentState; step: number }
  | { type: 'model_delta'; step: number; delta: ChatDelta }
  | { type: 'repair'; step: number; repair: RepairEvent }
  | { type: 'thought'; step: number; text: string }
  | { type: 'tool_call'; step: number; tool: string; args: unknown }
  | { type: 'approval'; step: number; request: ApprovalRequest; approved: boolean }
  | { type: 'tool_result'; step: number; execution: ToolExecution }
  | {
      type: 'compaction';
      step: number;
      compacted: number;
      tokensBefore: number;
      tokensAfter: number;
    }
  | { type: 'verify'; step: number; command: string; ok: boolean; output: string }
  | {
      type: 'diff_proposed';
      step: number;
      relPath: string;
      diff: string;
      isNewFile: boolean;
      /** True when the change is waiting in the review list (ask-destructive mode). */
      awaitingReview: boolean;
      lineRanges: LineRange[];
    }
  | { type: 'context'; step: number; usedTokens: number; numCtx: number }
  | { type: 'warning'; step: number; message: string }
  | { type: 'done'; step: number; final: string; verified: boolean | null }
  | { type: 'abort'; step: number; reason: AbortReason; message: string };

export interface AgentOptions {
  client: LlmClient;
  model: string;
  workspace: Workspace;
  task: string;
  /** A getter lets the UI switch modes while a task runs. */
  mode?: PolicyMode | (() => PolicyMode);
  /** Asked for risky actions. Default: decline everything (safe for headless runs). */
  approve?: Approver;
  maxSteps?: number;
  /** How tool calls are expressed to the model. Default `envelope` (constrained JSON). */
  strategy?: StrategyMode;
  /** Model capabilities from `client.show()`; used when `strategy` is `auto`. */
  capabilities?: readonly string[];
  /** Context window in tokens (passed to Ollama as `num_ctx`; drives compaction). */
  numCtx?: number;
  temperature?: number;
  keepAlive?: string | number;
  /** Commands that must pass before the agent may finish. `undefined` = auto-detect, `[]` = none. */
  verifyCommands?: readonly string[];
  /** Verification failures fed back to the model before it is allowed to finish anyway. */
  maxVerifyRounds?: number;
  config?: Partial<ToolConfig>;
  tools?: readonly Tool[];
  changes?: ChangeSet;
  /** Extra role-specific instructions appended to the system prompt (planner, reviewer). */
  roleInstructions?: string;
  signal?: AbortSignal;
  onEvent?: (event: AgentEvent) => void;
  /** Receives the raw prompts and replies of every model call (for the debug panel and log files). */
  log?: SessionLog;
  /** Waits between retries when the model server is unreachable. Default 1 s, 3 s, 8 s. */
  retryDelaysMs?: readonly number[];
}

export interface AgentRunResult {
  status: 'done' | 'aborted';
  reason?: AbortReason;
  /** The model's final answer, or the abort explanation. */
  message: string;
  steps: number;
  /** `null` when no verification ran (nothing changed, or none configured). */
  verified: boolean | null;
  changedFiles: string[];
  changes: ChangeSet;
  model: string;
  repairs: number;
  toolCalls: number;
}

const RETRY_DELAYS_MS = [1000, 3000, 8000] as const;

/** Server down, restarting or briefly overloaded; a model that is still loading shows up as one of these too. */
function isRetryable(err: unknown): boolean {
  if (!isLlmError(err)) return false;
  if (err.code === 'connection' || err.code === 'timeout') return true;
  return err.code === 'http' && (err.status === undefined || err.status >= 500);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'undefined';
}

function observation(tool: string, ok: boolean, output: string): ChatMessage {
  return {
    role: 'user',
    content: `${OBSERVATION_PREFIX} (${tool}) ${ok ? 'ok' : 'FAILED'}:\n${output}`,
  };
}

/**
 * The agent: PLAN (model picks the next action) -> ACT (policy-checked tool call) -> OBSERVE
 * (result goes back to the model) -> VERIFY (before finishing, if files changed) -> loop, until
 * DONE or ABORT. Never throws for model/tool problems; those become events and an abort reason.
 */
export async function runAgent(opts: AgentOptions): Promise<AgentRunResult> {
  const emit = (e: AgentEvent) => opts.onEvent?.(e);
  const maxSteps = opts.maxSteps ?? DEFAULT_MAX_STEPS;
  const numCtx = opts.numCtx ?? DEFAULT_NUM_CTX;
  const getMode = (): PolicyMode =>
    typeof opts.mode === 'function' ? opts.mode() : (opts.mode ?? DEFAULT_POLICY_MODE);
  const changes = opts.changes ?? new ChangeSet();
  const verifyCommands = [...(opts.verifyCommands ?? (await detectVerifyCommands(opts.workspace)))];
  const baseConfig = resolveToolConfig(opts.config ?? {});
  // Verification commands are trusted project config: they run without prompting (except in ask-always).
  const config: ToolConfig = {
    ...baseConfig,
    allowCommands: [...baseConfig.allowCommands, ...verifyCommands],
  };

  let step = 0;
  let toolCalls = 0;
  let repairs = 0;
  const changed = new Set<string>();
  let verified: boolean | null = null;
  let lastFailure = '';

  const approve: Approver = async (request, signal) => {
    const approved = opts.approve ? await opts.approve(request, signal) : false;
    emit({ type: 'approval', step, request, approved });
    return approved;
  };
  const executor = new ToolExecutor({
    tools: opts.tools ?? DEFAULT_TOOLS,
    context: { workspace: opts.workspace, config },
    changes,
    approve,
    mode: getMode,
  });

  const finish = (
    status: 'done' | 'aborted',
    message: string,
    reason?: AbortReason,
  ): AgentRunResult => {
    emit({ type: 'state', state: status === 'done' ? 'DONE' : 'ABORT', step });
    if (status === 'done') emit({ type: 'done', step, final: message, verified });
    else emit({ type: 'abort', step, reason: reason ?? 'model_error', message });
    return {
      status,
      ...(reason === undefined ? {} : { reason }),
      message,
      steps: step,
      verified,
      changedFiles: [...changed].sort(),
      changes,
      model: opts.model,
      repairs,
      toolCalls,
    };
  };

  const strategy = createToolCallStrategy(executor.tools, {
    mode: opts.strategy ?? 'envelope',
    ...(opts.capabilities ? { capabilities: opts.capabilities } : {}),
  });

  emit({ type: 'state', state: 'PLAN', step: 0 });
  const repoMap = await buildRepoMap(opts.workspace, config);
  const wsName = opts.workspace.root.split(/[\\/]/).filter(Boolean).at(-1) ?? 'workspace';
  let messages: ChatMessage[] = [
    {
      role: 'system',
      content: buildSystemPrompt({
        workspaceName: wsName,
        repoMap,
        formatInstructions: strategy.instructions(),
        verifyCommands,
        maxSteps,
        ...(opts.roleInstructions ? { roleInstructions: opts.roleInstructions } : {}),
      }),
    },
    { role: 'user', content: `Task: ${opts.task}` },
  ];

  const recent: string[] = [];
  let strikes = 0;
  let invalidInARow = 0;
  let verifyFailures = 0;
  const maxVerifyRounds = opts.maxVerifyRounds ?? 3;

  /** Runs every verify command; returns the combined failure text, or undefined when all pass. */
  const runVerify = async (): Promise<string | undefined> => {
    emit({ type: 'state', state: 'VERIFY', step });
    let failure: string | undefined;
    for (const command of verifyCommands) {
      const ex = await executor.execute(
        'run_terminal_command',
        { command, timeout_ms: 180_000 },
        opts.signal,
      );
      emit({ type: 'verify', step, command, ok: ex.result.ok, output: ex.result.output });
      if (!ex.result.ok) {
        failure = `${failure ? `${failure}\n\n` : ''}${ex.result.output}`;
        break;
      }
    }
    return failure;
  };

  /** One model turn. Connection failures and server errors are retried a few times with a pause. */
  const callModelWithRetry = async (atStep: number) => {
    const delays = opts.retryDelaysMs ?? RETRY_DELAYS_MS;
    for (let attempt = 0; ; attempt++) {
      try {
        return await runToolCallTurn({
          client: opts.client,
          model: opts.model,
          strategy,
          messages,
          options: {
            numCtx,
            ...(opts.temperature === undefined ? {} : { temperature: opts.temperature }),
          },
          ...(opts.keepAlive === undefined ? {} : { keepAlive: opts.keepAlive }),
          ...(opts.signal ? { signal: opts.signal } : {}),
          onDelta: (delta) => emit({ type: 'model_delta', step: atStep, delta }),
          onRepair: (repair) => {
            repairs++;
            opts.log?.append('repair', { step: atStep, ...repair });
            emit({ type: 'repair', step: atStep, repair });
          },
        });
      } catch (err) {
        const wait = delays[attempt];
        if (wait === undefined || !isRetryable(err) || opts.signal?.aborted) throw err;
        const why = isLlmError(err, 'connection')
          ? 'The model server is not reachable'
          : 'The model server returned an error';
        emit({
          type: 'warning',
          step: atStep,
          message: `${why}. Retrying in ${Math.round(wait / 1000)} s (${attempt + 1}/${delays.length})…`,
        });
        await sleep(wait, opts.signal);
      }
    }
  };

  while (step < maxSteps) {
    if (opts.signal?.aborted) return finish('aborted', 'Stopped by the user.', 'stopped');
    step++;
    emit({ type: 'state', state: 'PLAN', step });

    const compaction = compactMessages(messages, numCtx);
    if (compaction.compacted > 0) {
      messages = compaction.messages;
      emit({
        type: 'compaction',
        step,
        compacted: compaction.compacted,
        tokensBefore: compaction.tokensBefore,
        tokensAfter: compaction.tokensAfter,
      });
    }

    emit({ type: 'context', step, usedTokens: messagesTokens(messages), numCtx });

    let turn;
    try {
      opts.log?.append('prompt', { step, model: opts.model, messages });
      turn = await callModelWithRetry(step);
    } catch (err) {
      if (isLlmError(err, 'aborted') || opts.signal?.aborted) {
        return finish('aborted', 'Stopped by the user.', 'stopped');
      }
      const message = err instanceof Error ? err.message : String(err);
      opts.log?.append('model_error', { step, message });
      return finish('aborted', `Model error: ${message}`, 'model_error');
    }
    opts.log?.append('response', {
      step,
      ok: turn.ok,
      attempts: turn.attempts,
      rawReply: turn.rawReply,
      ...(turn.ok ? {} : { error: turn.error }),
    });

    if (!turn.ok) {
      invalidInARow++;
      emit({ type: 'warning', step, message: `Unusable model reply: ${turn.error}` });
      if (invalidInARow >= MAX_INVALID_TURNS_IN_A_ROW) {
        return finish(
          'aborted',
          `The model kept producing invalid replies (${turn.error}).`,
          'invalid_model_output',
        );
      }
      messages.push({
        role: 'user',
        content: `Your last reply could not be used (${turn.error}). Reply with one valid action.`,
      });
      continue;
    }
    invalidInARow = 0;

    const { thought, action } = turn.envelope;
    if (thought) emit({ type: 'thought', step, text: thought });

    if (action.kind === 'final') {
      messages.push({
        role: 'assistant',
        content: JSON.stringify({ thought, action: { final: action.final } }),
      });
      if (verifyCommands.length > 0 && verified === false) {
        verifyFailures++;
        if (verifyFailures > maxVerifyRounds) {
          return finish(
            'done',
            `${action.final}\n\n[Warning: verification still failing after ${maxVerifyRounds} attempts.]`,
          );
        }
        messages.push(
          observation(
            'verify',
            false,
            `${lastFailure}\n\nThe checks are still failing, so the task is not finished. Fix the problem, then give the final answer again.`,
          ),
        );
        continue;
      }
      return finish('done', action.final);
    }

    // ACT
    emit({ type: 'state', state: 'ACT', step });
    emit({ type: 'tool_call', step, tool: action.tool, args: action.args });
    messages.push({
      role: 'assistant',
      content: JSON.stringify({ thought, action: { tool: action.tool, args: action.args } }),
    });

    const key = `${action.tool}:${stableStringify(action.args)}`;
    const repeats = recent.filter((k) => k === key).length;
    recent.push(key);
    if (recent.length > REPEAT_WINDOW) recent.shift();

    let execution: ToolExecution;
    if (repeats + 1 >= REPEAT_WARN_AT) {
      strikes++;
      const message =
        `You already made this exact ${action.tool} call ${repeats} time(s) recently. ` +
        'It was not run again. Use what you already learned, try a different approach, or give your final answer.';
      emit({ type: 'warning', step, message });
      if (strikes >= REPEAT_ABORT_STRIKES) {
        return finish(
          'aborted',
          `The agent kept repeating ${action.tool} without making progress.`,
          'repeated_action',
        );
      }
      execution = {
        tool: action.tool,
        args: action.args,
        result: { ok: false, output: message },
        decision: undefined,
        approval: 'not_needed',
      };
    } else {
      execution = await executor.execute(action.tool, action.args, opts.signal);
      toolCalls++;
    }

    // OBSERVE
    emit({ type: 'state', state: 'OBSERVE', step });
    emit({ type: 'tool_result', step, execution });
    if (execution.applied) {
      const { before, after, relPath } = execution.applied;
      emit({
        type: 'diff_proposed',
        step,
        relPath,
        diff: unifiedDiff(relPath, before, after),
        isNewFile: before === null,
        awaitingReview: getMode() === 'ask-destructive',
        lineRanges:
          before !== null && after !== null ? changedRanges(relPath, before, after).ranges : [],
      });
    }
    if (execution.applied) {
      verified = null;
      changed.add(execution.applied.relPath);
    }
    let observed = execution.result.output;
    if (execution.applied && verifyCommands.length > 0) {
      // Show the model what its edit did to the project checks right away; small models cannot
      // be trusted to ask for that themselves.
      const failure = await runVerify();
      if (failure === undefined) {
        verified = true;
        observed +=
          '\n\nProject checks PASSED after this edit. If the task is complete, give the final answer now.';
      } else {
        verified = false;
        lastFailure = failure;
        observed += `\n\nProject checks FAILED after this edit:\n${failure}\nFix the source code (not the tests), then check again.`;
      }
      emit({ type: 'state', state: 'OBSERVE', step });
    }
    messages.push(observation(action.tool, execution.result.ok, observed));

    if (opts.signal?.aborted) return finish('aborted', 'Stopped by the user.', 'stopped');
  }

  return finish('aborted', `Reached the step limit (${maxSteps}) without finishing.`, 'max_steps');
}
