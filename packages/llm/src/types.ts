/** A JSON Schema document (as produced by `z.toJSONSchema`). */
export type JsonSchema = { [key: string]: unknown };

export type ChatRole = 'system' | 'user' | 'assistant' | 'tool';

export interface ToolCall {
  /** Provider-assigned id (OpenAI-compatible servers) or a synthesised `call_<n>` (Ollama). */
  id: string;
  name: string;
  /** Parsed arguments object, or the raw string when the provider sent unparsable JSON. */
  arguments: unknown;
  /** Arguments exactly as received, for repair and logging. */
  rawArguments: string;
}

export interface ChatMessage {
  role: ChatRole;
  content: string;
  /** Tool calls made by an assistant message (native tool-calling only). */
  toolCalls?: readonly ToolCall[];
  /** For `role: 'tool'`: which call this message answers. */
  toolCallId?: string;
  /** For `role: 'tool'`: the tool's name (Ollama uses this instead of an id). */
  toolName?: string;
}

/** A tool exposed to the model through native tool calling. */
export interface ToolDefinition {
  name: string;
  description: string;
  parameters: JsonSchema;
}

export interface ChatOptions {
  /** Defaults to {@link DEFAULT_TEMPERATURE}. */
  temperature?: number;
  /** Context window size. Ollama only; OpenAI-compatible servers fix it at load time. */
  numCtx?: number;
  /** Max tokens to generate. */
  numPredict?: number;
  /** CPU threads. Ollama only. */
  numThread?: number;
  topP?: number;
  seed?: number;
  stop?: readonly string[];
}

export const DEFAULT_TEMPERATURE = 0.2;

export interface ChatRequest {
  model: string;
  messages: readonly ChatMessage[];
  /** `'json'` for free-form JSON, or a JSON schema for constrained decoding. */
  format?: 'json' | JsonSchema;
  tools?: readonly ToolDefinition[];
  options?: ChatOptions;
  /** Ollama `keep_alive` (e.g. `'10m'`, or `0` to unload after the call). */
  keepAlive?: string | number;
  /** Ollama `think` flag for reasoning models (e.g. qwen3). */
  think?: boolean;
  signal?: AbortSignal;
}

export interface ChatStats {
  /** Prompt tokens as counted by the server (Ollama `prompt_eval_count`). */
  promptEvalCount?: number;
  /** Generated tokens (Ollama `eval_count`). */
  evalCount?: number;
  totalDurationMs?: number;
  doneReason?: string;
}

export type ChatDelta =
  | { type: 'content'; text: string }
  | { type: 'thinking'; text: string }
  | { type: 'tool_call'; call: ToolCall }
  | { type: 'done'; stats: ChatStats };

export interface ModelInfo {
  name: string;
  sizeBytes?: number;
  family?: string;
  parameterSize?: string;
  quantization?: string;
}

export interface ModelDetails {
  name: string;
  family?: string;
  /** Maximum context length the model supports, when the server reports it. */
  contextLength?: number;
  /** e.g. `completion`, `tools`, `thinking`, `vision`, `embedding`. */
  capabilities: readonly string[];
}

export type ClientKind = 'ollama' | 'openai-compat';

/** Common interface of every local model backend. */
export interface LlmClient {
  readonly kind: ClientKind;
  readonly baseUrl: string;
  listModels(signal?: AbortSignal): Promise<ModelInfo[]>;
  show(model: string, signal?: AbortSignal): Promise<ModelDetails>;
  /** Streams a chat completion. Throws {@link LlmError} on failure (code `aborted` when cancelled). */
  chat(request: ChatRequest): AsyncIterable<ChatDelta>;
}

export interface ClientOptions {
  baseUrl?: string;
  /** Timeout for non-streaming calls (`listModels`, `show`). Default 10 s. */
  requestTimeoutMs?: number;
  /** Injectable fetch, for tests and network auditing. */
  fetch?: typeof fetch;
}

/** A model currently resident in the server's memory (Ollama `/api/ps`). */
export interface RunningModel {
  name: string;
  /** Total memory the loaded model occupies (weights + KV cache). */
  sizeBytes: number;
  /** Part of it held in GPU memory (0 on CPU-only machines). */
  sizeVramBytes: number;
  /** When the server will unload it, if known. */
  expiresAt?: string;
}

/** Memory control exposed by servers that can load and unload models on demand (Ollama). */
export interface ModelControl {
  /** Models currently loaded, with their sizes. */
  ps(signal?: AbortSignal): Promise<RunningModel[]>;
  /** Unloads a model immediately (`keep_alive: 0`). */
  unload(model: string, signal?: AbortSignal): Promise<void>;
  /** Loads a model into memory with an empty prompt and keeps it for `keepAlive`. */
  preload(model: string, keepAlive: string | number, signal?: AbortSignal): Promise<void>;
}

export function isModelControl(client: unknown): client is ModelControl {
  return (
    typeof client === 'object' &&
    client !== null &&
    'ps' in client &&
    'unload' in client &&
    'preload' in client
  );
}

/** Servers that can turn text into vectors (Ollama `/api/embed`, OpenAI-style `/v1/embeddings`). */
export interface EmbeddingClient {
  /** One vector per input, in order. Throws {@link LlmError} on failure. */
  embed(model: string, inputs: readonly string[], signal?: AbortSignal): Promise<number[][]>;
}

export function isEmbeddingClient(client: unknown): client is EmbeddingClient {
  return typeof client === 'object' && client !== null && 'embed' in client;
}
