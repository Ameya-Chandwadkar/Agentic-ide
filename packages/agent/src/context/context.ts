import type { ChatMessage } from '@localpilot/llm';

/** Rough token estimate (~4 characters per token; good enough for budgeting, not billing). */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export function messagesTokens(messages: readonly ChatMessage[]): number {
  // +4 per message approximates role/formatting overhead.
  return messages.reduce((n, m) => n + estimateTokens(m.content) + 4, 0);
}

/** Compaction starts once the conversation fills this fraction of the context window. */
export const COMPACTION_THRESHOLD = 0.7;

export interface CompactionResult {
  messages: ChatMessage[];
  /** Observations replaced by stubs. */
  compacted: number;
  tokensBefore: number;
  tokensAfter: number;
}

/** Marker prefix of tool observations (so compaction can recognise them). */
export const OBSERVATION_PREFIX = 'Tool result';

export function isObservation(m: ChatMessage): boolean {
  return m.role === 'tool' || (m.role === 'user' && m.content.startsWith(OBSERVATION_PREFIX));
}

function stub(m: ChatMessage): string {
  const firstLine = m.content.split('\n', 1)[0] ?? '';
  const lines = m.content.split('\n').length;
  const head = firstLine.length > 100 ? `${firstLine.slice(0, 97)}...` : firstLine;
  return `${head}\n[output elided to save context: ${lines} lines, ${m.content.length} chars. Re-run the tool if you need it again.]`;
}

/**
 * Keeps the conversation inside the model's window. When it passes {@link COMPACTION_THRESHOLD}
 * of `contextTokens`, the oldest tool observations (largest first within the old region) are
 * replaced by one-line stubs until it is back under ~50%. The system prompt, the task and the
 * last `keepRecent` messages are never touched, and no model call is needed.
 */
export function compactMessages(
  messages: readonly ChatMessage[],
  contextTokens: number,
  keepRecent = 6,
): CompactionResult {
  const before = messagesTokens(messages);
  const out = messages.map((m) => ({ ...m }));
  if (before <= contextTokens * COMPACTION_THRESHOLD) {
    return { messages: out, compacted: 0, tokensBefore: before, tokensAfter: before };
  }

  const target = contextTokens * 0.5;
  const protectedFrom = Math.max(2, out.length - keepRecent); // keep system + task
  const candidates = out
    .map((m, i) => ({ m, i }))
    .filter(({ m, i }) => i >= 2 && i < protectedFrom && isObservation(m) && m.content.length > 300)
    .sort((a, b) => a.i - b.i);

  let compacted = 0;
  let tokens = before;
  for (const { m } of candidates) {
    if (tokens <= target) break;
    const old = estimateTokens(m.content);
    m.content = stub(m);
    tokens -= old - estimateTokens(m.content);
    compacted++;
  }

  // Still too big (e.g. huge assistant messages): drop the oldest whole messages after the task.
  let dropped = 0;
  while (tokens > contextTokens * 0.85 && out.length - keepRecent > 3) {
    const removed = out.splice(2, 1)[0];
    if (!removed) break;
    tokens -= estimateTokens(removed.content) + 4;
    dropped++;
  }
  if (dropped > 0) {
    out.splice(2, 0, {
      role: 'user',
      content: `[${dropped} older message(s) were dropped to fit the context window.]`,
    });
    tokens += 20;
  }
  return {
    messages: out,
    compacted: compacted + dropped,
    tokensBefore: before,
    tokensAfter: tokens,
  };
}
