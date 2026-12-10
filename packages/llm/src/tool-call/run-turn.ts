import { type CollectedChat, collectChat } from '../collect.js';
import type { ChatDelta, ChatMessage, ChatOptions, ChatStats, LlmClient } from '../types.js';
import type { ActionEnvelope } from './envelope.js';
import type { RepairStep } from './json-repair.js';
import type { ToolCallStrategy } from './strategy.js';

export const DEFAULT_MAX_REPAIRS = 2;

/** Logged for every repair so prompts and schemas can be tuned. */
export type RepairEvent =
  | { kind: 'deterministic'; attempt: number; steps: RepairStep[]; rawReply: string }
  | { kind: 'reprompt'; attempt: number; error: string; rawReply: string }
  | { kind: 'failed'; attempt: number; error: string; rawReply: string };

export interface ToolCallTurnOptions {
  client: LlmClient;
  model: string;
  strategy: ToolCallStrategy;
  /** Conversation so far; should already include `strategy.instructions()` in the system prompt. */
  messages: readonly ChatMessage[];
  options?: ChatOptions;
  keepAlive?: string | number;
  think?: boolean;
  signal?: AbortSignal;
  /** Re-prompts allowed after the first attempt. Default 2. */
  maxRepairs?: number;
  onDelta?: (delta: ChatDelta) => void;
  onRepair?: (event: RepairEvent) => void;
}

export type ToolCallTurnResult =
  | {
      ok: true;
      envelope: ActionEnvelope;
      /** Model calls made, including re-prompts. */
      attempts: number;
      repairs: RepairEvent[];
      stats: ChatStats;
      rawReply: string;
    }
  | { ok: false; error: string; attempts: number; repairs: RepairEvent[]; rawReply: string };

function rawText(reply: CollectedChat): string {
  if (reply.toolCalls.length === 0) return reply.content;
  const calls = reply.toolCalls.map((c) => `${c.name}(${c.rawArguments})`).join(', ');
  return reply.content ? `${reply.content}\n[tool calls] ${calls}` : `[tool calls] ${calls}`;
}

/**
 * Runs one model turn and returns exactly one validated action envelope.
 * Invalid replies are first repaired deterministically, then re-prompted with the validation
 * error (up to `maxRepairs` times), then reported as a failed step. Aborts throw `LlmError`.
 */
export async function runToolCallTurn(opts: ToolCallTurnOptions): Promise<ToolCallTurnResult> {
  const maxRepairs = opts.maxRepairs ?? DEFAULT_MAX_REPAIRS;
  const repairs: RepairEvent[] = [];
  const log = (e: RepairEvent) => {
    repairs.push(e);
    opts.onRepair?.(e);
  };
  const messages: ChatMessage[] = [...opts.messages];

  for (let attempt = 1; ; attempt++) {
    const reply = await collectChat(
      opts.client.chat({
        model: opts.model,
        messages,
        ...opts.strategy.requestFields(),
        options: opts.options,
        keepAlive: opts.keepAlive,
        think: opts.think,
        signal: opts.signal,
      }),
      opts.onDelta,
    );
    const raw = rawText(reply);
    const outcome = opts.strategy.parse(reply);

    if (outcome.ok) {
      if (outcome.repairs.length > 0) {
        log({ kind: 'deterministic', attempt, steps: outcome.repairs, rawReply: raw });
      }
      return {
        ok: true,
        envelope: outcome.envelope,
        attempts: attempt,
        repairs,
        stats: reply.stats,
        rawReply: raw,
      };
    }

    if (attempt > maxRepairs) {
      log({ kind: 'failed', attempt, error: outcome.error, rawReply: raw });
      return {
        ok: false,
        error: `Model reply was still invalid after ${maxRepairs} repair attempt(s): ${outcome.error}`,
        attempts: attempt,
        repairs,
        rawReply: raw,
      };
    }
    log({ kind: 'reprompt', attempt, error: outcome.error, rawReply: raw });
    messages.push(...opts.strategy.repairMessages(reply, outcome.error));
  }
}
