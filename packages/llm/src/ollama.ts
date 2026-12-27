import { z } from 'zod';
import { LlmError } from './errors.js';
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  type HttpContext,
  httpRequest,
  mapFetchError,
  normalizeBaseUrl,
  parseBody,
  parseJsonLine,
  readJson,
  readLines,
  tryParseJson,
} from './http.js';
import {
  type ChatDelta,
  type ChatMessage,
  type ChatOptions,
  type ChatRequest,
  type ClientOptions,
  DEFAULT_TEMPERATURE,
  type LlmClient,
  type ModelControl,
  type ModelDetails,
  type ModelInfo,
  type RunningModel,
} from './types.js';

/** Default Ollama endpoint. The only host LocalPilot talks to unless the user reconfigures it. */
export const DEFAULT_OLLAMA_BASE_URL = 'http://localhost:11434';

const TagsResponse = z.object({
  models: z.array(
    z.object({
      name: z.string(),
      size: z.number().optional(),
      details: z
        .object({
          family: z.string().optional(),
          parameter_size: z.string().optional(),
          quantization_level: z.string().optional(),
        })
        .optional(),
    }),
  ),
});

const PsResponse = z.object({
  models: z
    .array(
      z.object({
        name: z.string(),
        size: z.number().optional(),
        size_vram: z.number().optional(),
        expires_at: z.string().optional(),
      }),
    )
    .default([]),
});

const ShowResponse = z.object({
  model_info: z.record(z.string(), z.unknown()).optional(),
  capabilities: z.array(z.string()).optional(),
  details: z.object({ family: z.string().optional() }).optional(),
});

const ChatChunk = z.object({
  message: z
    .object({
      content: z.string().optional(),
      thinking: z.string().optional(),
      tool_calls: z
        .array(
          z.object({
            function: z.object({ name: z.string(), arguments: z.unknown() }),
          }),
        )
        .optional(),
    })
    .optional(),
  done: z.boolean().optional(),
  done_reason: z.string().optional(),
  total_duration: z.number().optional(),
  prompt_eval_count: z.number().optional(),
  eval_count: z.number().optional(),
  error: z.string().optional(),
});

/** Client for Ollama's native API (`/api/tags`, `/api/show`, `/api/chat` NDJSON streaming). */
const EmbedResponse = z.object({ embeddings: z.array(z.array(z.number())) });

export class OllamaClient implements LlmClient, ModelControl {
  readonly kind = 'ollama' as const;
  readonly baseUrl: string;
  private readonly ctx: HttpContext;

  constructor(options: ClientOptions = {}) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl ?? DEFAULT_OLLAMA_BASE_URL);
    this.ctx = {
      baseUrl: this.baseUrl,
      serverLabel: 'Ollama',
      connectHint:
        'Is Ollama running? Start it with `ollama serve` (or the Ollama app), or change the model endpoint in settings.',
      fetchImpl: options.fetch ?? fetch,
      requestTimeoutMs: options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    };
  }

  async listModels(signal?: AbortSignal): Promise<ModelInfo[]> {
    const res = await httpRequest(this.ctx, '/api/tags', { method: 'GET', signal, timeout: true });
    const body = parseBody(TagsResponse, await readJson(res, this.ctx, signal), '/api/tags');
    return body.models.map((m) => ({
      name: m.name,
      sizeBytes: m.size,
      family: m.details?.family,
      parameterSize: m.details?.parameter_size,
      quantization: m.details?.quantization_level,
    }));
  }

  async show(model: string, signal?: AbortSignal): Promise<ModelDetails> {
    const res = await httpRequest(this.ctx, '/api/show', {
      method: 'POST',
      body: { model },
      signal,
      timeout: true,
    });
    const body = parseBody(ShowResponse, await readJson(res, this.ctx, signal), '/api/show');
    return {
      name: model,
      family: body.details?.family,
      contextLength: findContextLength(body.model_info),
      capabilities: body.capabilities ?? ['completion'],
    };
  }

  async ps(signal?: AbortSignal): Promise<RunningModel[]> {
    const res = await httpRequest(this.ctx, '/api/ps', { method: 'GET', signal, timeout: true });
    const body = parseBody(PsResponse, await readJson(res, this.ctx, signal), '/api/ps');
    return body.models.map((m) => ({
      name: m.name,
      sizeBytes: m.size ?? 0,
      sizeVramBytes: m.size_vram ?? 0,
      expiresAt: m.expires_at,
    }));
  }

  async unload(model: string, signal?: AbortSignal): Promise<void> {
    const res = await httpRequest(this.ctx, '/api/generate', {
      method: 'POST',
      body: { model, prompt: '', keep_alive: 0, stream: false },
      signal,
      timeout: true,
    });
    await res.arrayBuffer();
  }

  async embed(model: string, inputs: readonly string[], signal?: AbortSignal): Promise<number[][]> {
    if (inputs.length === 0) return [];
    // No timeout: the first call may have to load the model. Callers abort.
    const res = await httpRequest(this.ctx, '/api/embed', {
      method: 'POST',
      body: { model, input: inputs, truncate: true },
      signal,
      timeout: false,
    });
    const body = parseBody(EmbedResponse, await readJson(res, this.ctx, signal), '/api/embed');
    if (body.embeddings.length !== inputs.length) {
      throw new LlmError(
        'protocol',
        `Ollama returned ${body.embeddings.length} embeddings for ${inputs.length} inputs.`,
      );
    }
    return body.embeddings;
  }

  async preload(model: string, keepAlive: string | number, signal?: AbortSignal): Promise<void> {
    // No timeout: reading a multi-GB model from a slow disk can take minutes. Callers abort.
    const res = await httpRequest(this.ctx, '/api/generate', {
      method: 'POST',
      body: { model, prompt: '', keep_alive: keepAlive, stream: false },
      signal,
      timeout: false,
    });
    await res.arrayBuffer();
  }

  async *chat(request: ChatRequest): AsyncGenerator<ChatDelta> {
    const body: Record<string, unknown> = {
      model: request.model,
      messages: request.messages.map(toOllamaMessage),
      stream: true,
      options: toOllamaOptions(request.options),
    };
    if (request.format !== undefined) body['format'] = request.format;
    if (request.tools !== undefined && request.tools.length > 0) {
      body['tools'] = request.tools.map((t) => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: t.parameters },
      }));
    }
    if (request.keepAlive !== undefined) body['keep_alive'] = request.keepAlive;
    if (request.think !== undefined) body['think'] = request.think;

    const res = await httpRequest(this.ctx, '/api/chat', {
      method: 'POST',
      body,
      signal: request.signal,
      timeout: false,
    });
    if (!res.body) throw new LlmError('protocol', 'Ollama returned an empty response body.');

    let callIndex = 0;
    try {
      for await (const line of readLines(res.body)) {
        if (line.trim() === '') continue;
        const chunk = parseBody(ChatChunk, parseJsonLine(line), '/api/chat');
        if (chunk.error !== undefined) {
          const notFound = /not found/i.test(chunk.error);
          throw new LlmError(notFound ? 'model_not_found' : 'http', `Ollama error: ${chunk.error}`);
        }
        const msg = chunk.message;
        if (msg?.thinking) yield { type: 'thinking', text: msg.thinking };
        if (msg?.content) yield { type: 'content', text: msg.content };
        for (const tc of msg?.tool_calls ?? []) {
          const args = tc.function.arguments;
          yield {
            type: 'tool_call',
            call: {
              id: `call_${callIndex++}`,
              name: tc.function.name,
              arguments: typeof args === 'string' ? tryParseJson(args) : args,
              rawArguments: typeof args === 'string' ? args : JSON.stringify(args),
            },
          };
        }
        if (chunk.done) {
          yield {
            type: 'done',
            stats: {
              promptEvalCount: chunk.prompt_eval_count,
              evalCount: chunk.eval_count,
              totalDurationMs:
                chunk.total_duration === undefined ? undefined : chunk.total_duration / 1e6,
              doneReason: chunk.done_reason,
            },
          };
          return;
        }
      }
    } catch (err) {
      throw mapFetchError(err, this.ctx, request.signal);
    }
    throw new LlmError('protocol', 'Ollama stream ended before the response was complete.');
  }
}

function toOllamaMessage(m: ChatMessage): Record<string, unknown> {
  const out: Record<string, unknown> = { role: m.role, content: m.content };
  if (m.toolCalls && m.toolCalls.length > 0) {
    out['tool_calls'] = m.toolCalls.map((c) => ({
      function: { name: c.name, arguments: c.arguments },
    }));
  }
  if (m.role === 'tool' && m.toolName !== undefined) out['tool_name'] = m.toolName;
  return out;
}

export function toOllamaOptions(o: ChatOptions = {}): Record<string, unknown> {
  const out: Record<string, unknown> = { temperature: o.temperature ?? DEFAULT_TEMPERATURE };
  if (o.numCtx !== undefined) out['num_ctx'] = o.numCtx;
  if (o.numPredict !== undefined) out['num_predict'] = o.numPredict;
  if (o.numThread !== undefined) out['num_thread'] = o.numThread;
  if (o.topP !== undefined) out['top_p'] = o.topP;
  if (o.seed !== undefined) out['seed'] = o.seed;
  if (o.stop !== undefined) out['stop'] = o.stop;
  return out;
}

/** Ollama reports context length as `<architecture>.context_length` inside `model_info`. */
function findContextLength(info: Record<string, unknown> | undefined): number | undefined {
  if (!info) return undefined;
  for (const [key, value] of Object.entries(info)) {
    if (key.endsWith('.context_length') && typeof value === 'number') return value;
  }
  return undefined;
}
