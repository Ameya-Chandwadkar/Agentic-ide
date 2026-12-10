import { afterEach, describe, expect, it } from 'vitest';
import { collectChat } from './collect.js';
import { LlmError } from './errors.js';
import { OpenAICompatClient } from './openai-compat.js';
import { type MockServer, sendJson, startMockServer, writeSse } from './testing/mock-server.js';

let server: MockServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

const delta = (d: Record<string, unknown>, finish: string | null = null) => ({
  choices: [{ index: 0, delta: d, finish_reason: finish }],
});

describe('OpenAICompatClient', () => {
  it('lists models from /v1/models and accepts a base URL ending in /v1', async () => {
    server = await startMockServer({
      'GET /v1/models': ({ res }) =>
        sendJson(res, 200, { object: 'list', data: [{ id: 'qwen2.5-coder-7b-instruct' }] }),
    });
    const client = new OpenAICompatClient({ baseUrl: `${server.baseUrl}/v1/` });
    expect(client.baseUrl).toBe(server.baseUrl);
    expect(await client.listModels()).toEqual([{ name: 'qwen2.5-coder-7b-instruct' }]);
  });

  it('show() reports unknown models as model_not_found', async () => {
    server = await startMockServer({
      'GET /v1/models': ({ res }) => sendJson(res, 200, { data: [{ id: 'a' }] }),
    });
    const client = new OpenAICompatClient({ baseUrl: server.baseUrl });
    expect(await client.show('a')).toEqual({ name: 'a', capabilities: ['completion'] });
    await expect(client.show('b')).rejects.toMatchObject({ code: 'model_not_found' });
  });

  it('streams SSE content and usage', async () => {
    server = await startMockServer({
      'POST /v1/chat/completions': ({ res }) =>
        writeSse(res, [
          delta({ role: 'assistant', content: 'Hel' }),
          delta({ content: 'lo' }),
          delta({}, 'stop'),
          { choices: [], usage: { prompt_tokens: 11, completion_tokens: 2 } },
        ]),
    });
    const reply = await collectChat(
      new OpenAICompatClient({ baseUrl: server.baseUrl }).chat({
        model: 'm',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    );
    expect(reply.content).toBe('Hello');
    expect(reply.stats).toMatchObject({ promptEvalCount: 11, evalCount: 2, doneReason: 'stop' });
  });

  it('maps a JSON schema format to response_format and options to OpenAI fields', async () => {
    server = await startMockServer({
      'POST /v1/chat/completions': ({ res }) => writeSse(res, [delta({ content: '{}' }, 'stop')]),
    });
    const schema = { type: 'object' };
    await collectChat(
      new OpenAICompatClient({ baseUrl: server.baseUrl }).chat({
        model: 'm',
        messages: [],
        format: schema,
        options: { numPredict: 128, seed: 1, numCtx: 4096 },
      }),
    );
    expect(server.requests[0]?.body).toEqual({
      model: 'm',
      messages: [],
      stream: true,
      stream_options: { include_usage: true },
      temperature: 0.2,
      max_tokens: 128,
      seed: 1,
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'response', strict: true, schema },
      },
    });
  });

  it('assembles tool calls whose arguments arrive in fragments', async () => {
    server = await startMockServer({
      'POST /v1/chat/completions': ({ res }) =>
        writeSse(res, [
          delta({
            tool_calls: [
              { index: 0, id: 'call_abc', function: { name: 'read_file', arguments: '{"pa' } },
            ],
          }),
          delta({ tool_calls: [{ index: 0, function: { arguments: 'th":"a.ts"}' } }] }),
          delta({}, 'tool_calls'),
        ]),
    });
    const reply = await collectChat(
      new OpenAICompatClient({ baseUrl: server.baseUrl }).chat({ model: 'm', messages: [] }),
    );
    expect(reply.toolCalls).toEqual([
      {
        id: 'call_abc',
        name: 'read_file',
        arguments: { path: 'a.ts' },
        rawArguments: '{"path":"a.ts"}',
      },
    ]);
  });

  it('accepts a stream closed after finish_reason without [DONE]', async () => {
    server = await startMockServer({
      'POST /v1/chat/completions': ({ res }) =>
        writeSse(res, [delta({ content: 'ok' }, 'stop')], false),
    });
    const reply = await collectChat(
      new OpenAICompatClient({ baseUrl: server.baseUrl }).chat({ model: 'm', messages: [] }),
    );
    expect(reply.content).toBe('ok');
  });

  it('aborts an in-flight generation', async () => {
    server = await startMockServer({
      'POST /v1/chat/completions': ({ res }) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify(delta({ content: 'x' }))}\n\n`);
      },
    });
    const controller = new AbortController();
    const run = collectChat(
      new OpenAICompatClient({ baseUrl: server.baseUrl }).chat({
        model: 'm',
        messages: [],
        signal: controller.signal,
      }),
      () => controller.abort(),
    );
    await expect(run).rejects.toBeInstanceOf(LlmError);
    await expect(run).rejects.toMatchObject({ code: 'aborted' });
    await server.closed(0);
  });

  it('gives an actionable message when the server is down', async () => {
    const tmp = await startMockServer({});
    await tmp.close();
    await expect(
      new OpenAICompatClient({ baseUrl: tmp.baseUrl }).listModels(),
    ).rejects.toMatchObject({
      code: 'connection',
      message: expect.stringContaining('Model server not reachable'),
    });
  });
});
