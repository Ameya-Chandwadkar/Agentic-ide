import type { ChatDelta, ChatRequest, LlmClient, ModelDetails, ModelInfo } from '@localpilot/llm';

/** One scripted model reply: raw text, or a function of the request (for assertions). */
export type ScriptedReply = string | ((req: ChatRequest) => string);

/** JSON for an envelope that calls a tool. */
export function toolReply(tool: string, args: unknown, thought = 'working'): string {
  return JSON.stringify({ thought, action: { tool, args } });
}

export function finalReply(final: string, thought = 'done'): string {
  return JSON.stringify({ thought, action: { final } });
}

/** An LlmClient that replays a script, one reply per chat call, and records the requests. */
export class FakeLlmClient implements LlmClient {
  readonly kind = 'ollama' as const;
  readonly baseUrl = 'http://127.0.0.1:0';
  readonly requests: ChatRequest[] = [];
  private index = 0;

  constructor(private readonly script: readonly ScriptedReply[]) {}

  listModels(): Promise<ModelInfo[]> {
    return Promise.resolve([{ name: 'fake-coder:7b' }]);
  }

  show(model: string): Promise<ModelDetails> {
    return Promise.resolve({ name: model, capabilities: ['completion'] });
  }

  get calls(): number {
    return this.index;
  }

  async *chat(request: ChatRequest): AsyncIterable<ChatDelta> {
    this.requests.push(request);
    const entry = this.script[this.index++];
    if (entry === undefined)
      throw new Error(`FakeLlmClient: script exhausted at call ${this.index}`);
    const text = typeof entry === 'function' ? entry(request) : entry;
    yield { type: 'content', text };
    yield { type: 'done', stats: { promptEvalCount: 10, evalCount: 5 } };
  }
}
