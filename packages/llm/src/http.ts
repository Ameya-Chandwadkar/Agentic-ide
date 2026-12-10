import { z } from 'zod';
import { LlmError, isAbortLike, isLlmError } from './errors.js';

export interface HttpContext {
  baseUrl: string;
  /** Human name of the server, used in error messages ("Ollama", "Model server"). */
  serverLabel: string;
  /** Appended to connection errors, telling the user how to fix it. */
  connectHint: string;
  fetchImpl: typeof fetch;
  requestTimeoutMs: number;
}

export const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

/**
 * Normalises a user-supplied base URL (trims whitespace and trailing slashes) and rejects
 * anything that is not plain http(s), so request builders can safely append paths.
 */
export function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  const url = new URL(trimmed);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Unsupported protocol in model endpoint: ${url.protocol}`);
  }
  return trimmed;
}

export function truncate(text: string, max = 300): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

interface RequestInit {
  method: 'GET' | 'POST';
  body?: unknown;
  signal?: AbortSignal | undefined;
  /** Apply `requestTimeoutMs`. Off for streaming chat, where model loading can take minutes. */
  timeout: boolean;
}

/** Performs a request and maps every failure mode to an actionable {@link LlmError}. */
export async function httpRequest(
  ctx: HttpContext,
  path: string,
  init: RequestInit,
): Promise<Response> {
  const timeoutSignal = init.timeout ? AbortSignal.timeout(ctx.requestTimeoutMs) : undefined;
  const signals = [init.signal, timeoutSignal].filter((s): s is AbortSignal => s !== undefined);
  const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];

  let res: Response;
  try {
    res = await ctx.fetchImpl(`${ctx.baseUrl}${path}`, {
      method: init.method,
      headers: init.body === undefined ? undefined : { 'content-type': 'application/json' },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal,
    });
  } catch (err) {
    throw mapFetchError(err, ctx, init.signal, timeoutSignal);
  }

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    const detail = extractErrorMessage(text) ?? (truncate(text) || res.statusText);
    const notFound = /model.*not found|not found.*model|no such model/i.test(detail);
    throw new LlmError(
      notFound ? 'model_not_found' : 'http',
      `${ctx.serverLabel} returned HTTP ${res.status}: ${detail}`,
      { status: res.status },
    );
  }
  return res;
}

export function mapFetchError(
  err: unknown,
  ctx: HttpContext,
  userSignal: AbortSignal | undefined,
  timeoutSignal?: AbortSignal,
): LlmError {
  if (isLlmError(err)) return err;
  if (userSignal?.aborted) {
    return new LlmError('aborted', 'Request was cancelled.', { cause: err });
  }
  if (timeoutSignal?.aborted) {
    return new LlmError(
      'timeout',
      `${ctx.serverLabel} at ${ctx.baseUrl} did not respond within ${ctx.requestTimeoutMs} ms.`,
      { cause: err },
    );
  }
  if (isAbortLike(err)) {
    return new LlmError('aborted', 'Request was cancelled.', { cause: err });
  }
  const code = errorCode(err);
  return new LlmError(
    'connection',
    `${ctx.serverLabel} not reachable at ${ctx.baseUrl}${code ? ` (${code})` : ''}. ${ctx.connectHint}`,
    { cause: err },
  );
}

function errorCode(err: unknown): string | undefined {
  let cur: unknown = err;
  for (let depth = 0; depth < 4 && typeof cur === 'object' && cur !== null; depth++) {
    if ('code' in cur && typeof cur.code === 'string') return cur.code;
    cur = 'cause' in cur ? cur.cause : undefined;
  }
  return undefined;
}

export async function readJson(
  res: Response,
  ctx: HttpContext,
  signal: AbortSignal | undefined,
): Promise<unknown> {
  let text: string;
  try {
    text = await res.text();
  } catch (err) {
    throw mapFetchError(err, ctx, signal);
  }
  return parseJsonLine(text);
}

/** Parses one JSON document from the server; malformed JSON is a protocol error. */
export function parseJsonLine(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new LlmError('protocol', `Malformed JSON from model server: ${truncate(text)}`);
  }
}

/** Parses JSON the model wrote (e.g. tool arguments); returns the raw string when unparsable. */
export function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** Validates a server response body against its expected shape. */
export function parseBody<T>(schema: z.ZodType<T>, value: unknown, endpoint: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new LlmError(
      'protocol',
      `Unexpected response shape from ${endpoint}: ${truncate(z.prettifyError(parsed.error))}`,
    );
  }
  return parsed.data;
}

/** Pulls `error` / `error.message` out of a JSON error body. */
export function extractErrorMessage(text: string): string | undefined {
  try {
    const body: unknown = JSON.parse(text);
    if (typeof body !== 'object' || body === null || !('error' in body)) return undefined;
    const e = body.error;
    if (typeof e === 'string') return e;
    if (typeof e === 'object' && e !== null && 'message' in e && typeof e.message === 'string') {
      return e.message;
    }
  } catch {
    // not JSON
  }
  return undefined;
}

/**
 * Splits a byte stream into lines (handles chunks that cut lines in half and `\r\n`).
 * Cancels the underlying stream when the consumer stops early, closing the connection.
 */
export async function* readLines(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let finished = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).replace(/\r$/, '');
        buffer = buffer.slice(idx + 1);
        yield line;
      }
    }
    buffer += decoder.decode();
    if (buffer.length > 0) yield buffer.replace(/\r$/, '');
    finished = true;
  } finally {
    if (!finished) await reader.cancel().catch(() => undefined);
  }
}

/** Groups SSE lines into events and yields each event's `data` payload. */
export async function* readSseData(lines: AsyncIterable<string>): AsyncGenerator<string> {
  let data: string[] = [];
  for await (const line of lines) {
    if (line === '') {
      if (data.length > 0) yield data.join('\n');
      data = [];
    } else if (line.startsWith('data:')) {
      data.push(line.slice(5).replace(/^ /, ''));
    }
    // `event:`, `id:`, `retry:` and `:` comments are ignored.
  }
  if (data.length > 0) yield data.join('\n');
}
