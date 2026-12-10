import { afterEach, describe, expect, it } from 'vitest';
import { collectChat } from './collect.js';
import { normalizeBaseUrl } from './http.js';
import { OllamaClient } from './ollama.js';
import { OpenAICompatClient } from './openai-compat.js';
import {
  type MockServer,
  ollamaChunks,
  sendJson,
  startMockServer,
  writeNdjson,
  writeSse,
} from './testing/mock-server.js';

/** Wraps fetch so every URL the clients request can be audited. */
function auditedFetch() {
  const urls: string[] = [];
  const impl: typeof fetch = (input, init) => {
    urls.push(input instanceof Request ? input.url : String(input));
    return fetch(input, init);
  };
  return { urls, impl };
}

let server: MockServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

describe('network boundary', () => {
  it('clients only ever contact the configured endpoint', async () => {
    server = await startMockServer({
      'GET /api/tags': ({ res }) => sendJson(res, 200, { models: [{ name: 'm' }] }),
      'POST /api/show': ({ res }) => sendJson(res, 200, { capabilities: ['completion'] }),
      'POST /api/chat': ({ res }) => writeNdjson(res, ollamaChunks('hi')),
      'GET /v1/models': ({ res }) => sendJson(res, 200, { data: [{ id: 'm' }] }),
      'POST /v1/chat/completions': ({ res }) =>
        writeSse(res, [{ choices: [{ delta: { content: 'hi' }, finish_reason: 'stop' }] }]),
    });
    const { urls, impl } = auditedFetch();
    const ollama = new OllamaClient({ baseUrl: server.baseUrl, fetch: impl });
    const compat = new OpenAICompatClient({ baseUrl: server.baseUrl, fetch: impl });

    await ollama.listModels();
    await ollama.show('m');
    await collectChat(ollama.chat({ model: 'm', messages: [] }));
    await compat.listModels();
    await compat.show('m');
    await collectChat(compat.chat({ model: 'm', messages: [] }));

    expect(urls.length).toBeGreaterThanOrEqual(6);
    const origin = new URL(server.baseUrl).origin;
    for (const url of urls) expect(new URL(url).origin).toBe(origin);
  });

  it('rejects non-http endpoints', () => {
    expect(() => normalizeBaseUrl('file:///etc/passwd')).toThrow(/Unsupported protocol/);
    expect(() => new OllamaClient({ baseUrl: 'ftp://localhost' })).toThrow(/Unsupported protocol/);
  });

  it('normalises trailing slashes', () => {
    expect(new OllamaClient({ baseUrl: 'http://localhost:11434///' }).baseUrl).toBe(
      'http://localhost:11434',
    );
  });
});
