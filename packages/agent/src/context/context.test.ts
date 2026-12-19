import type { ChatMessage } from '@localpilot/llm';
import { describe, expect, it } from 'vitest';
import {
  COMPACTION_THRESHOLD,
  compactMessages,
  estimateTokens,
  messagesTokens,
} from './context.js';

const obs = (n: number, size = 2000): ChatMessage => ({
  role: 'user',
  content: `Tool result (read_file) ok:\n${`line ${n}\n`.repeat(size / 8)}`,
});
const asst = (n: number): ChatMessage => ({ role: 'assistant', content: `{"step":${n}}` });

function conversation(pairs: number): ChatMessage[] {
  const m: ChatMessage[] = [
    { role: 'system', content: 'system prompt' },
    { role: 'user', content: 'Task: fix it' },
  ];
  for (let i = 0; i < pairs; i++) m.push(asst(i), obs(i));
  return m;
}

describe('compactMessages', () => {
  it('leaves a conversation under 70% of the window untouched', () => {
    const msgs = conversation(3);
    const r = compactMessages(msgs, 100_000);
    expect(r.compacted).toBe(0);
    expect(r.messages).toEqual(msgs);
  });

  it('stubs the oldest observations once over 70%, keeping system, task and recent turns', () => {
    const msgs = conversation(12);
    const window = Math.ceil(messagesTokens(msgs) / (COMPACTION_THRESHOLD + 0.1));
    const r = compactMessages(msgs, window);
    expect(r.compacted).toBeGreaterThan(0);
    expect(r.tokensAfter).toBeLessThan(r.tokensBefore);
    expect(r.messages[0]).toEqual(msgs[0]);
    expect(r.messages[1]).toEqual(msgs[1]);
    expect(r.messages.slice(-6)).toEqual(msgs.slice(-6));
    const stubbed = r.messages.filter((m) => m.content.includes('[output elided'));
    expect(stubbed.length).toBe(r.compacted);
    expect(stubbed[0]?.content).toMatch(/^Tool result \(read_file\) ok:/);
    expect(r.tokensAfter).toBeLessThanOrEqual(window * 0.5 + 100);
  });

  it('does not mutate its input', () => {
    const msgs = conversation(12);
    const copy = JSON.stringify(msgs);
    compactMessages(msgs, Math.ceil(messagesTokens(msgs) / 1.2));
    expect(JSON.stringify(msgs)).toBe(copy);
  });

  it('drops old messages as a last resort and says so', () => {
    const msgs: ChatMessage[] = [
      { role: 'system', content: 's' },
      { role: 'user', content: 'Task' },
      ...Array.from({ length: 20 }, (_, i): ChatMessage => ({
        role: 'assistant',
        content: 'x'.repeat(400 + i),
      })),
    ];
    const r = compactMessages(msgs, 500);
    expect(r.messages[2]?.content).toMatch(/older message\(s\) were dropped/);
    expect(r.messages.length).toBeLessThan(msgs.length);
    expect(r.messages.slice(-6)).toEqual(msgs.slice(-6));
  });
});

it('estimates ~4 chars per token', () => {
  expect(estimateTokens('abcd'.repeat(10))).toBe(10);
});
