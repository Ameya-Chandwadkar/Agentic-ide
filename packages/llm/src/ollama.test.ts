import { afterEach, describe, expect, it } from 'vitest';
import { collectChat } from './collect.js';
import { LlmError } from './errors.js';
import { OllamaClient } from './ollama.js';
import {
  type MockServer,
  ollamaChunks,
  sendJson,
  startMockServer,
  writeNdjson,
} from './testing/mock-server.js';
import type { ChatDelta } from './types.js';

let server: MockServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

async function expectLlmError(p: Promise<unknown>, code: LlmError['code']): Promise<LlmError> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(LlmError);
  expect((err as LlmError).code).toBe(code);
  return err as LlmError;
}

describe('OllamaClient discovery', () => {
  it('lists installed models with details', async () => {
    server = await startMockServer({
      'GET /api/tags': ({ res }) =>
        sendJson(res, 200, {
          models: [
            {
              name: 'qwen2.5-coder:7b',
              size: 4_700_000_000,
              details: { family: 'qwen2', parameter_size: '7.6B', quantization_level: 'Q4_K_M' },
            },
            { name: 'nomic-embed-text:latest', size: 274_000_000 },
          ],
        }),
    });
    const models = await new OllamaClient({ baseUrl: server.baseUrl }).listModels();
    expect(models).toEqual([
      {
        name: 'qwen2.5-coder:7b',
        sizeBytes: 4_700_000_000,
        family: 'qwen2',
        parameterSize: '7.6B',
        quantization: 'Q4_K_M',
      },
      {
        name: 'nomic-embed-text:latest',
        sizeBytes: 274_000_000,
        family: undefined,
        parameterSize: undefined,
        quantization: undefined,
      },
    ]);
  });

  it('reads context length and capabilities from /api/show', async () => {
    server = await startMockServer({
      'POST /api/show': ({ res }) =>
        sendJson(res, 200, {
          details: { family: 'qwen2' },
          model_info: { 'general.architecture': 'qwen2', 'qwen2.context_length': 32768 },
          capabilities: ['completion', 'tools', 'insert'],
        }),
    });
    const details = await new OllamaClient({ baseUrl: server.baseUrl }).show('qwen2.5-coder:7b');
    expect(details).toEqual({
      name: 'qwen2.5-coder:7b',
      family: 'qwen2',
      contextLength: 32768,
      capabilities: ['completion', 'tools', 'insert'],
    });
    expect(server.requests[0]?.body).toEqual({ model: 'qwen2.5-coder:7b' });
  });

  it('maps "model not found" to model_not_found', async () => {
    server = await startMockServer({
      'POST /api/show': ({ res }) => sendJson(res, 404, { error: "model 'nope' not found" }),
    });
    const err = await expectLlmError(
      new OllamaClient({ baseUrl: server.baseUrl }).show('nope'),
      'model_not_found',
    );
    expect(err.status).toBe(404);
  });

  it('gives an actionable message when Ollama is not running', async () => {
    const tmp = await startMockServer({});
    const deadUrl = tmp.baseUrl;
    await tmp.close();
    const err = await expectLlmError(
      new OllamaClient({ baseUrl: deadUrl }).listModels(),
      'connection',
    );
    expect(err.message).toContain(`Ollama not reachable at ${deadUrl}`);
    expect(err.message).toContain('ollama serve');
  });

  it('times out a hung discovery request', async () => {
    server = await startMockServer({ 'GET /api/tags': () => undefined /* never responds */ });
    const client = new OllamaClient({ baseUrl: server.baseUrl, requestTimeoutMs: 100 });
    await expectLlmError(client.listModels(), 'timeout');
  });
});

describe('OllamaClient.chat', () => {
  it('streams content deltas across split NDJSON chunks and reports stats', async () => {
    server = await startMockServer({
      'POST /api/chat': ({ res }) => writeNdjson(res, ollamaChunks('Hello, local world!'), true),
    });
    const client = new OllamaClient({ baseUrl: server.baseUrl });
    const deltas: ChatDelta[] = [];
    const reply = await collectChat(
      client.chat({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }),
      (d) => deltas.push(d),
    );
    expect(reply.content).toBe('Hello, local world!');
    expect(deltas.filter((d) => d.type === 'content').length).toBeGreaterThan(1);
    expect(reply.stats).toEqual({
      promptEvalCount: 42,
      evalCount: 7,
      totalDurationMs: 5,
      doneReason: 'stop',
    });
  });

  it('sends format, tools, options (temperature default 0.2) and keep_alive', async () => {
    server = await startMockServer({
      'POST /api/chat': ({ res }) => writeNdjson(res, ollamaChunks('{}')),
    });
    const client = new OllamaClient({ baseUrl: server.baseUrl });
    const format = { type: 'object', properties: { a: { type: 'string' } } };
    await collectChat(
      client.chat({
        model: 'm',
        messages: [{ role: 'user', content: 'x' }],
        format,
        tools: [{ name: 't', description: 'd', parameters: { type: 'object' } }],
        options: { numCtx: 8192, numThread: 4 },
        keepAlive: '10m',
        think: false,
      }),
    );
    expect(server.requests[0]?.body).toEqual({
      model: 'm',
      messages: [{ role: 'user', content: 'x' }],
      stream: true,
      format,
      tools: [
        {
          type: 'function',
          function: { name: 't', description: 'd', parameters: { type: 'object' } },
        },
      ],
      options: { temperature: 0.2, num_ctx: 8192, num_thread: 4 },
      keep_alive: '10m',
      think: false,
    });
  });

  it('emits native tool calls', async () => {
    server = await startMockServer({
      'POST /api/chat': ({ res }) =>
        writeNdjson(res, [
          {
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [{ function: { name: 'read_file', arguments: { path: 'a.ts' } } }],
            },
            done: false,
          },
          { message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop' },
        ]),
    });
    const reply = await collectChat(
      new OllamaClient({ baseUrl: server.baseUrl }).chat({ model: 'm', messages: [] }),
    );
    expect(reply.toolCalls).toEqual([
      {
        id: 'call_0',
        name: 'read_file',
        arguments: { path: 'a.ts' },
        rawArguments: '{"path":"a.ts"}',
      },
    ]);
  });

  it('surfaces an error line in the middle of the stream', async () => {
    server = await startMockServer({
      'POST /api/chat': ({ res }) =>
        writeNdjson(res, [
          { message: { content: 'par' }, done: false },
          { error: 'model runner has unexpectedly stopped' },
        ]),
    });
    const err = await expectLlmError(
      collectChat(new OllamaClient({ baseUrl: server.baseUrl }).chat({ model: 'm', messages: [] })),
      'http',
    );
    expect(err.message).toContain('unexpectedly stopped');
  });

  it('rejects a stream that ends without done', async () => {
    server = await startMockServer({
      'POST /api/chat': ({ res }) =>
        writeNdjson(res, [{ message: { content: 'cut' }, done: false }]),
    });
    await expectLlmError(
      collectChat(new OllamaClient({ baseUrl: server.baseUrl }).chat({ model: 'm', messages: [] })),
      'protocol',
    );
  });

  it('aborts an in-flight generation and closes the connection', async () => {
    server = await startMockServer({
      'POST /api/chat': ({ res }) => {
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.write(`${JSON.stringify({ message: { content: 'first' }, done: false })}\n`);
        // ...then hang, like a slow model.
      },
    });
    const controller = new AbortController();
    const client = new OllamaClient({ baseUrl: server.baseUrl });
    const started = Date.now();
    const run = collectChat(
      client.chat({ model: 'm', messages: [], signal: controller.signal }),
      (d) => {
        if (d.type === 'content') controller.abort();
      },
    );
    await expectLlmError(run, 'aborted');
    await server.closed(0);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('closes the connection when the consumer stops iterating early', async () => {
    server = await startMockServer({
      'POST /api/chat': ({ res }) => {
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.write(`${JSON.stringify({ message: { content: 'a' }, done: false })}\n`);
      },
    });
    const client = new OllamaClient({ baseUrl: server.baseUrl });
    for await (const d of client.chat({ model: 'm', messages: [] })) {
      expect(d).toEqual({ type: 'content', text: 'a' });
      break;
    }
    await server.closed(0);
  });
});
