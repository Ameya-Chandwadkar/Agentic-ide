import type { ChatDelta, ChatStats, ToolCall } from './types.js';

export interface CollectedChat {
  content: string;
  thinking: string;
  toolCalls: ToolCall[];
  stats: ChatStats;
}

/** Drains a chat stream into a single reply, forwarding each delta to `onDelta` as it arrives. */
export async function collectChat(
  stream: AsyncIterable<ChatDelta>,
  onDelta?: (delta: ChatDelta) => void,
): Promise<CollectedChat> {
  const out: CollectedChat = { content: '', thinking: '', toolCalls: [], stats: {} };
  for await (const delta of stream) {
    onDelta?.(delta);
    switch (delta.type) {
      case 'content':
        out.content += delta.text;
        break;
      case 'thinking':
        out.thinking += delta.text;
        break;
      case 'tool_call':
        out.toolCalls.push(delta.call);
        break;
      case 'done':
        out.stats = delta.stats;
        break;
    }
  }
  return out;
}
