import type {
  ChatDelta,
  ChatRequest,
  LlmClient,
  ModelControl,
  ModelDetails,
  ModelInfo,
  RunningModel,
} from '@localpilot/llm';
import type { ScriptedReply } from './fake-llm.js';

const GB = 1024 ** 3;

/**
 * In-memory Ollama: tracks installed/loaded models (for the ModelRouter) and replays one script
 * per model for chat calls, recording every request with the model it was sent to.
 */
import { HashEmbedder } from './hash-embedder.js';

export class FakeOllama implements LlmClient, ModelControl {
  readonly kind = 'ollama' as const;
  readonly baseUrl = 'http://127.0.0.1:0';
  readonly requests: ChatRequest[] = [];
  readonly calls: string[] = [];
  readonly loaded = new Map<string, number>();
  /** Models whose preload fails (simulated out-of-memory). */
  readonly failLoad = new Set<string>();
  /** Deterministic offline embeddings (word hashing). */
  readonly embedder = new HashEmbedder();
  private readonly cursor = new Map<string, number>();

  constructor(
    private readonly sizesGb: Record<string, number>,
    private readonly scripts: Record<string, readonly ScriptedReply[]>,
    preloaded: readonly string[] = [],
  ) {
    for (const m of preloaded) this.loaded.set(m, sizesGb[m] ?? 0);
  }

  embed(model: string, inputs: readonly string[]): Promise<number[][]> {
    return this.embedder.embed(model, inputs);
  }

  listModels(): Promise<ModelInfo[]> {
    return Promise.resolve(
      Object.entries(this.sizesGb).map(([name, gb]) => ({ name, sizeBytes: gb * GB })),
    );
  }

  show(model: string): Promise<ModelDetails> {
    return Promise.resolve({ name: model, capabilities: ['completion'] });
  }

  ps(): Promise<RunningModel[]> {
    return Promise.resolve(
      [...this.loaded].map(([name, gb]) => ({ name, sizeBytes: gb * GB, sizeVramBytes: 0 })),
    );
  }

  unload(model: string): Promise<void> {
    this.calls.push(`unload ${model}`);
    this.loaded.delete(model);
    return Promise.resolve();
  }

  preload(model: string): Promise<void> {
    this.calls.push(`load ${model}`);
    if (this.failLoad.has(model)) {
      return Promise.reject(new Error('model requires more system memory than is available'));
    }
    this.loaded.set(model, this.sizesGb[model] ?? 0);
    return Promise.resolve();
  }

  requestsFor(model: string): ChatRequest[] {
    return this.requests.filter((r) => r.model === model);
  }

  async *chat(request: ChatRequest): AsyncIterable<ChatDelta> {
    this.requests.push(request);
    const script = this.scripts[request.model];
    const i = this.cursor.get(request.model) ?? 0;
    this.cursor.set(request.model, i + 1);
    const entry = script?.[i];
    if (entry === undefined)
      throw new Error(`FakeOllama: script for ${request.model} exhausted at call ${i + 1}`);
    yield { type: 'content', text: typeof entry === 'function' ? entry(request) : entry };
    yield { type: 'done', stats: { promptEvalCount: 10, evalCount: 5 } };
  }
}
