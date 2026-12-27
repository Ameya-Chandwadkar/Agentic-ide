import { afterEach, describe, expect, it } from 'vitest';
import { LlmError } from './errors.js';
import { OllamaClient } from './ollama.js';
import { OpenAICompatClient } from './openai-compat.js';
import { type MockServer, sendJson, startMockServer } from './testing/mock-server.js';
import { isEmbeddingClient } from './types.js';

let server: MockServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

describe('embeddings', () => {
  it('Ollama: sends one batch and returns vectors in order', async () => {
    server = await startMockServer({
      'POST /api/embed': ({ res, body }) => {
        const input = (body as { input: string[] }).input;
        sendJson(res, 200, { embeddings: input.map((t) => [t.length, 1]) });
      },
    });
    const client = new OllamaClient({ baseUrl: server.baseUrl });
    expect(isEmbeddingClient(client)).toBe(true);
    expect(await client.embed('nomic-embed-text', ['a', 'bbb'])).toEqual([
      [1, 1],
      [3, 1],
    ]);
    expect(server.requests[0]?.body).toMatchObject({
      model: 'nomic-embed-text',
      input: ['a', 'bbb'],
    });
    expect(await client.embed('nomic-embed-text', [])).toEqual([]);
  });

  it('Ollama: a missing model is a model_not_found error, a short reply a protocol error', async () => {
    server = await startMockServer({
      'POST /api/embed': ({ res, body }) => {
        if ((body as { model: string }).model === 'missing')
          return sendJson(res, 404, { error: 'model "missing" not found, try pulling it first' });
        sendJson(res, 200, { embeddings: [[1]] });
      },
    });
    const client = new OllamaClient({ baseUrl: server.baseUrl });
    await expect(client.embed('missing', ['x'])).rejects.toMatchObject({ code: 'model_not_found' });
    await expect(client.embed('m', ['x', 'y'])).rejects.toBeInstanceOf(LlmError);
  });

  it('OpenAI-compatible: orders vectors by index', async () => {
    server = await startMockServer({
      'POST /v1/embeddings': ({ res }) =>
        sendJson(res, 200, {
          data: [
            { index: 1, embedding: [2] },
            { index: 0, embedding: [1] },
          ],
        }),
    });
    const client = new OpenAICompatClient({ baseUrl: server.baseUrl });
    expect(await client.embed('e', ['a', 'b'])).toEqual([[1], [2]]);
  });
});
