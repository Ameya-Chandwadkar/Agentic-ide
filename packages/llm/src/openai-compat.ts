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
  readSseData,
  tryParseJson,
} from './http.js';
import {
  type ChatDelta,
  type ChatMessage,
  type ChatRequest,
  type ChatStats,
  type ClientOptions,
  DEFAULT_TEMPERATURE,
  type LlmClient,
  type ModelDetails,
  type ModelInfo,
} from './types.js';

/** Default llama.cpp `llama-server` endpoint. LM Studio uses `http://localhost:1234`. */
export const DEFAULT_OPENAI_COMPAT_BASE_URL = 'http://localhost:8080';

const EmbeddingsResponse = z.object({
  data: z.array(z.object({ embedding: z.array(z.number()), index: z.number().optional() })),
});

const ModelsResponse = z.object({ data: z.array(z.object({ id: z.string() })) });

const StreamChunk = z.object({
  choices: z
    .array(
      z.object({
        delta: z
          .object({
            content: z.string().nullish(),
            reasoning_content: z.string().nullish(),
            tool_calls: z
              .array(
                z.object({
                  index: z.number().optional(),
                  id: z.string().nullish(),
                  function: z
                    .object({ name: z.string().nullish(), arguments: z.string().nullish() })
                    .optional(),
                }),
              )
              .nullish(),
          })
          .optional(),
        finish_reason: z.string().nullish(),
      }),
    )
    .optional(),
  usage: z
    .object({ prompt_tokens: z.number().optional(), completion_tokens: z.number().optional() })
    .nullish(),
  error: z.union([z.string(), z.object({ message: z.string() })]).optional(),
});

interface PendingToolCall {
  id: string;
  name: string;
  args: string;
}

/**
 * Client for OpenAI-compatible local servers (llama.cpp `llama-server`, LM Studio):
 * `/v1/models` and SSE-streamed `/v1/chat/completions`.
 *
 * Limitations versus Ollama: `numCtx`/`numThread`/`keepAlive`/`think` are ignored (fixed when the
 * server loads the model), and `show()` cannot discover context length or capabilities.
 */
export class OpenAICompatClient implements LlmClient {
  readonly kind = 'openai-compat' as const;
  readonly baseUrl: string;
  private readonly ctx: HttpContext;

  constructor(options: ClientOptions = {}) {
    // Accept both `http://host:port` and `http://host:port/v1`.
    this.baseUrl = normalizeBaseUrl(options.baseUrl ?? DEFAULT_OPENAI_COMPAT_BASE_URL).replace(
      /\/v1$/,
      '',
    );
    this.ctx = {
      baseUrl: this.baseUrl,
      serverLabel: 'Model server',
      connectHint:
        'Is the llama.cpp server / LM Studio server running? Start it, or change the model endpoint in settings.',
      fetchImpl: options.fetch ?? fetch,
      requestTimeoutMs: options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    };
  }

  async listModels(signal?: AbortSignal): Promise<ModelInfo[]> {
    const res = await httpRequest(this.ctx, '/v1/models', { method: 'GET', signal, timeout: true });
    const body = parseBody(ModelsResponse, await readJson(res, this.ctx, signal), '/v1/models');
    return body.data.map((m) => ({ name: m.id }));
  }

  async embed(model: string, inputs: readonly string[], signal?: AbortSignal): Promise<number[][]> {
    if (inputs.length === 0) return [];
    const res = await httpRequest(this.ctx, '/v1/embeddings', {
      method: 'POST',
      body: { model, input: inputs },
      signal,
      timeout: false,
    });
    const body = parseBody(
      EmbeddingsResponse,
      await readJson(res, this.ctx, signal),
      '/v1/embeddings',
    );
    const ordered = [...body.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    if (ordered.length !== inputs.length) {
      throw new LlmError(
        'protocol',
        `The server returned ${ordered.length} embeddings for ${inputs.length} inputs.`,
      );
    }
    return ordered.map((d) => d.embedding);
  }

  async show(model: string, signal?: AbortSignal): Promise<ModelDetails> {
    const models = await this.listModels(signal);
    if (!models.some((m) => m.name === model)) {
      throw new LlmError('model_not_found', `Model "${model}" is not available on the server.`);
    }
    const capabilities = /embed/i.test(model) ? ['embedding'] : ['completion'];
    return { name: model, capabilities };
  }

  async *chat(request: ChatRequest): AsyncGenerator<ChatDelta> {
    const o = request.options ?? {};
    const body: Record<string, unknown> = {
      model: request.model,
      messages: request.messages.map(toOpenAIMessage),
      stream: true,
      stream_options: { include_usage: true },
      temperature: o.temperature ?? DEFAULT_TEMPERATURE,
    };
    if (o.numPredict !== undefined) body['max_tokens'] = o.numPredict;
    if (o.topP !== undefined) body['top_p'] = o.topP;
    if (o.seed !== undefined) body['seed'] = o.seed;
    if (o.stop !== undefined) body['stop'] = o.stop;
    if (request.format === 'json') {
      body['response_format'] = { type: 'json_object' };
    } else if (request.format !== undefined) {
      body['response_format'] = {
        type: 'json_schema',
        json_schema: { name: 'response', strict: true, schema: request.format },
      };
    }
    if (request.tools !== undefined && request.tools.length > 0) {
      body['tools'] = request.tools.map((t) => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: t.parameters },
      }));
    }

    const res = await httpRequest(this.ctx, '/v1/chat/completions', {
      method: 'POST',
      body,
      signal: request.signal,
      timeout: false,
    });
    if (!res.body) throw new LlmError('protocol', 'Model server returned an empty response body.');

    const pending = new Map<number, PendingToolCall>();
    const stats: ChatStats = {};
    const started = Date.now();

    const flush = function* (): Generator<ChatDelta> {
      for (const [, tc] of [...pending.entries()].sort(([a], [b]) => a - b)) {
        yield {
          type: 'tool_call',
          call: {
            id: tc.id,
            name: tc.name,
            arguments: tryParseJson(tc.args),
            rawArguments: tc.args,
          },
        };
      }
      pending.clear();
      stats.totalDurationMs = Date.now() - started;
      yield { type: 'done', stats };
    };

    try {
      for await (const data of readSseData(readLines(res.body))) {
        if (data.trim() === '[DONE]') {
          yield* flush();
          return;
        }
        const chunk = parseBody(StreamChunk, parseJsonLine(data), '/v1/chat/completions');
        if (chunk.error !== undefined) {
          const message = typeof chunk.error === 'string' ? chunk.error : chunk.error.message;
          throw new LlmError('http', `Model server error: ${message}`);
        }
        if (chunk.usage) {
          stats.promptEvalCount = chunk.usage.prompt_tokens;
          stats.evalCount = chunk.usage.completion_tokens;
        }
        for (const choice of chunk.choices ?? []) {
          const d = choice.delta;
          if (d?.reasoning_content) yield { type: 'thinking', text: d.reasoning_content };
          if (d?.content) yield { type: 'content', text: d.content };
          for (const tc of d?.tool_calls ?? []) {
            const index = tc.index ?? 0;
            const cur = pending.get(index) ?? { id: `call_${index}`, name: '', args: '' };
            if (tc.id) cur.id = tc.id;
            if (tc.function?.name) cur.name += tc.function.name;
            if (tc.function?.arguments) cur.args += tc.function.arguments;
            pending.set(index, cur);
          }
          if (choice.finish_reason) stats.doneReason = choice.finish_reason;
        }
      }
    } catch (err) {
      throw mapFetchError(err, this.ctx, request.signal);
    }
    // Some servers close the stream without `[DONE]`; accept it if a finish reason arrived.
    if (stats.doneReason !== undefined) {
      yield* flush();
      return;
    }
    throw new LlmError('protocol', 'Model server stream ended before the response was complete.');
  }
}

function toOpenAIMessage(m: ChatMessage): Record<string, unknown> {
  const out: Record<string, unknown> = { role: m.role, content: m.content };
  if (m.toolCalls && m.toolCalls.length > 0) {
    out['tool_calls'] = m.toolCalls.map((c) => ({
      id: c.id,
      type: 'function',
      function: { name: c.name, arguments: c.rawArguments },
    }));
  }
  if (m.role === 'tool' && m.toolCallId !== undefined) out['tool_call_id'] = m.toolCallId;
  return out;
}
