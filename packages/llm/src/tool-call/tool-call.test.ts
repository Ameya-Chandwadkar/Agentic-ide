import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { OllamaClient } from '../ollama.js';
import {
  type MockServer,
  ollamaChunks,
  startMockServer,
  writeNdjson,
} from '../testing/mock-server.js';
import type { ChatDelta, ChatRequest, LlmClient, ToolCall } from '../types.js';
import {
  type ToolSpec,
  buildEnvelopeSchema,
  formatZodError,
  toModelJsonSchema,
} from './envelope.js';
import { type RepairEvent, runToolCallTurn } from './run-turn.js';
import { EnvelopeStrategy, NativeToolStrategy, createToolCallStrategy } from './strategy.js';

const tools: ToolSpec[] = [
  {
    name: 'read_file',
    description: 'Read lines of a file.',
    argsSchema: z.object({
      path: z.string(),
      start_line: z.number().int().optional(),
      end_line: z.number().int().optional(),
    }),
  },
  {
    name: 'list_dir',
    description: 'List a directory.',
    argsSchema: z.object({ path: z.string(), depth: z.number().int().default(1) }),
  },
];

interface ScriptedReply {
  content?: string;
  toolCalls?: ToolCall[];
}

/** An LlmClient that replays canned replies and records every request. */
function scriptedClient(replies: ScriptedReply[]) {
  const requests: ChatRequest[] = [];
  const client: LlmClient = {
    kind: 'ollama',
    baseUrl: 'http://fake',
    listModels: () => Promise.resolve([]),
    show: (name) => Promise.resolve({ name, capabilities: [] }),
    async *chat(req): AsyncGenerator<ChatDelta> {
      requests.push({ ...req, messages: [...req.messages] });
      const r = replies.shift();
      if (!r) throw new Error('no more scripted replies');
      await Promise.resolve();
      if (r.content) yield { type: 'content', text: r.content };
      for (const call of r.toolCalls ?? []) yield { type: 'tool_call', call };
      yield { type: 'done', stats: { evalCount: 1 } };
    },
  };
  return { client, requests };
}

const sys = { role: 'system' as const, content: 'You are a coding agent.' };
const user = { role: 'user' as const, content: 'Read src/a.ts' };

describe('envelope schema', () => {
  it('produces a model-friendly JSON schema with const tool names and no int noise', () => {
    const json = JSON.stringify(toModelJsonSchema(buildEnvelopeSchema(tools)));
    expect(json).toContain('"const":"read_file"');
    expect(json).toContain('"const":"list_dir"');
    expect(json).toContain('"maxLength":200');
    expect(json).not.toContain('9007199254740991');
    expect(json).not.toContain('$schema');
  });

  it('explains union failures by the most plausible branch', () => {
    const schema = buildEnvelopeSchema(tools);
    const explain = (v: unknown) => {
      const r = schema.safeParse(v);
      return r.success ? 'ok' : formatZodError(r.error);
    };
    expect(explain({ thought: 't', action: { tool: 'read_file', args: { path: 42 } } })).toBe(
      'action.args.path: Invalid input: expected string, received number',
    );
    expect(explain({ thought: 't', action: { tool: 'rm', args: {} } })).toMatch(
      /^action\.tool: Invalid discriminator value\. Expected 'read_file' \| 'list_dir'/,
    );
    expect(explain({ thought: 't', action: {} })).toBe(
      "action.tool: Invalid discriminator value. Expected 'read_file' | 'list_dir'",
    );
  });

  it('rejects unknown tools and bad args', () => {
    const schema = buildEnvelopeSchema(tools);
    expect(schema.safeParse({ thought: 't', action: { tool: 'rm', args: {} } }).success).toBe(
      false,
    );
    expect(
      schema.safeParse({ thought: 't', action: { tool: 'read_file', args: { path: 1 } } }).success,
    ).toBe(false);
    expect(schema.safeParse({ thought: 't', action: { final: 'ok' } }).success).toBe(true);
  });
});

describe('runToolCallTurn with the envelope strategy', () => {
  const strategy = new EnvelopeStrategy(tools);

  it('returns a validated action on the first try and sends the schema as format', async () => {
    const { client, requests } = scriptedClient([
      {
        content:
          '{"thought":"look at it","action":{"tool":"read_file","args":{"path":"src/a.ts"}}}',
      },
    ]);
    const r = await runToolCallTurn({ client, model: 'm', strategy, messages: [sys, user] });
    expect(r).toMatchObject({
      ok: true,
      attempts: 1,
      repairs: [],
      envelope: {
        thought: 'look at it',
        action: { kind: 'tool', tool: 'read_file', args: { path: 'src/a.ts' } },
      },
    });
    expect(requests[0]?.format).toEqual(strategy.jsonSchema);
  });

  it('applies schema defaults to tool args', async () => {
    const { client } = scriptedClient([
      { content: '{"thought":"","action":{"tool":"list_dir","args":{"path":"."}}}' },
    ]);
    const r = await runToolCallTurn({ client, model: 'm', strategy, messages: [user] });
    expect(r.ok && r.envelope.action).toEqual({
      kind: 'tool',
      tool: 'list_dir',
      args: { path: '.', depth: 1 },
    });
  });

  it('repairs fences and trailing commas deterministically and logs it', async () => {
    const { client, requests } = scriptedClient([
      { content: '```json\n{"thought":"done","action":{"final":"All good",},}\n```' },
    ]);
    const events: RepairEvent[] = [];
    const r = await runToolCallTurn({
      client,
      model: 'm',
      strategy,
      messages: [user],
      onRepair: (e) => events.push(e),
    });
    expect(r.ok && r.envelope).toEqual({
      thought: 'done',
      action: { kind: 'final', final: 'All good' },
    });
    expect(requests).toHaveLength(1);
    expect(events).toEqual([
      expect.objectContaining({
        kind: 'deterministic',
        steps: ['strip_code_fences', 'remove_trailing_commas'],
      }),
    ]);
  });

  it('truncates an overlong thought instead of failing', async () => {
    const long = 'x'.repeat(300);
    const { client } = scriptedClient([
      { content: JSON.stringify({ thought: long, action: { final: 'ok' } }) },
    ]);
    const r = await runToolCallTurn({ client, model: 'm', strategy, messages: [user] });
    expect(r.ok && r.envelope.thought).toHaveLength(200);
    expect(r.repairs[0]).toMatchObject({ kind: 'deterministic', steps: ['truncate_thought'] });
  });

  it('re-prompts with the exact validation error and the schema, then succeeds', async () => {
    const { client, requests } = scriptedClient([
      { content: '{"thought":"t","action":{"tool":"read_file","args":{"path":42}}}' },
      { content: '{"thought":"t","action":{"tool":"read_file","args":{"path":"42.ts"}}}' },
    ]);
    const events: RepairEvent[] = [];
    const r = await runToolCallTurn({
      client,
      model: 'm',
      strategy,
      messages: [sys, user],
      onRepair: (e) => events.push(e),
    });
    expect(r).toMatchObject({ ok: true, attempts: 2 });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: 'reprompt', attempt: 1 });
    expect(events[0]?.kind === 'reprompt' && events[0].error).toMatch(/action/);

    const retry = requests[1]?.messages ?? [];
    expect(retry).toHaveLength(4);
    expect(retry[2]).toEqual({
      role: 'assistant',
      content: '{"thought":"t","action":{"tool":"read_file","args":{"path":42}}}',
    });
    expect(retry[3]?.role).toBe('user');
    expect(retry[3]?.content).toContain(
      'Your previous reply was invalid: Schema validation failed',
    );
    expect(retry[3]?.content).toContain(JSON.stringify(strategy.jsonSchema));
  });

  it('fails the step after 2 repairs', async () => {
    const { client, requests } = scriptedClient([
      { content: 'I cannot do that' },
      { content: 'still prose' },
      { content: '{"thought": ' },
    ]);
    const events: RepairEvent[] = [];
    const r = await runToolCallTurn({
      client,
      model: 'm',
      strategy,
      messages: [user],
      onRepair: (e) => events.push(e),
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.attempts).toBe(3);
      expect(r.error).toMatch(/still invalid after 2 repair attempt\(s\): Invalid JSON/);
      expect(r.rawReply).toBe('{"thought": ');
    }
    expect(requests).toHaveLength(3);
    expect(events.map((e) => e.kind)).toEqual(['reprompt', 'reprompt', 'failed']);
  });
});

describe('runToolCallTurn with native tool calling', () => {
  const strategy = new NativeToolStrategy(tools);
  const call = (args: unknown, name = 'read_file'): ToolCall => ({
    id: 'call_1',
    name,
    arguments: args,
    rawArguments: typeof args === 'string' ? args : JSON.stringify(args),
  });

  it('sends tool definitions and accepts a valid call', async () => {
    const { client, requests } = scriptedClient([
      { content: 'Need to read it.', toolCalls: [call({ path: 'a.ts' })] },
    ]);
    const r = await runToolCallTurn({ client, model: 'm', strategy, messages: [user] });
    expect(r.ok && r.envelope).toEqual({
      thought: 'Need to read it.',
      action: { kind: 'tool', tool: 'read_file', args: { path: 'a.ts' } },
    });
    expect(requests[0]?.tools?.map((t) => t.name)).toEqual(['read_file', 'list_dir']);
    expect(requests[0]?.format).toBeUndefined();
  });

  it('repairs string arguments with trailing commas', async () => {
    const { client } = scriptedClient([{ toolCalls: [call('{"path": "a.ts",}')] }]);
    const r = await runToolCallTurn({ client, model: 'm', strategy, messages: [user] });
    expect(r.ok && r.envelope.action).toEqual({
      kind: 'tool',
      tool: 'read_file',
      args: { path: 'a.ts' },
    });
  });

  it('answers an invalid call with a tool error message and retries', async () => {
    const { client, requests } = scriptedClient([
      { toolCalls: [call({ path: 'a.ts' }, 'delete_everything')] },
      { toolCalls: [call({ path: 'a.ts' })] },
    ]);
    const r = await runToolCallTurn({ client, model: 'm', strategy, messages: [user] });
    expect(r).toMatchObject({ ok: true, attempts: 2 });
    const retry = requests[1]?.messages ?? [];
    expect(retry[1]).toMatchObject({ role: 'assistant', toolCalls: [{ id: 'call_1' }] });
    expect(retry[2]).toMatchObject({
      role: 'tool',
      toolCallId: 'call_1',
      toolName: 'delete_everything',
    });
    expect(retry[2]?.content).toContain('Unknown tool "delete_everything"');
  });

  it('treats plain text without a tool call as the final answer', async () => {
    const { client } = scriptedClient([{ content: 'The file exports two functions.' }]);
    const r = await runToolCallTurn({ client, model: 'm', strategy, messages: [user] });
    expect(r.ok && r.envelope.action).toEqual({
      kind: 'final',
      final: 'The file exports two functions.',
    });
  });

  it('accepts an envelope written as text by a native-mode model', async () => {
    const { client } = scriptedClient([
      { content: '{"thought":"t","action":{"tool":"list_dir","args":{"path":"src"}}}' },
    ]);
    const r = await runToolCallTurn({ client, model: 'm', strategy, messages: [user] });
    expect(r.ok && r.envelope.action).toMatchObject({ tool: 'list_dir', args: { path: 'src' } });
  });
});

describe('createToolCallStrategy', () => {
  it('uses native calling only when the model has the tools capability', () => {
    expect(createToolCallStrategy(tools, { capabilities: ['completion', 'tools'] }).kind).toBe(
      'native',
    );
    expect(createToolCallStrategy(tools, { capabilities: ['completion'] }).kind).toBe('envelope');
    expect(createToolCallStrategy(tools, { mode: 'envelope', capabilities: ['tools'] }).kind).toBe(
      'envelope',
    );
  });
});

describe('repair over HTTP (mock Ollama)', () => {
  let server: MockServer | undefined;
  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  it('repairs a malformed streamed reply, then re-prompts and succeeds', async () => {
    const replies = [
      'Sure:\n```json\n{"thought":"x","action":{"tool":"nope","args":{}}}\n```',
      '{"thought":"ok","action":{"tool":"read_file","args":{"path":"src/a.ts","start_line":1}},}',
    ];
    server = await startMockServer({
      'POST /api/chat': ({ res }) => writeNdjson(res, ollamaChunks(replies.shift() ?? ''), true),
    });
    const client = new OllamaClient({ baseUrl: server.baseUrl });
    const events: RepairEvent[] = [];
    const r = await runToolCallTurn({
      client,
      model: 'qwen2.5-coder:7b',
      strategy: new EnvelopeStrategy(tools),
      messages: [sys, user],
      options: { numCtx: 8192 },
      onRepair: (e) => events.push(e),
    });
    expect(r).toMatchObject({
      ok: true,
      attempts: 2,
      envelope: {
        action: { kind: 'tool', tool: 'read_file', args: { path: 'src/a.ts', start_line: 1 } },
      },
      stats: { promptEvalCount: 42 },
    });
    expect(events.map((e) => e.kind)).toEqual(['reprompt', 'deterministic']);
    expect(server.requests).toHaveLength(2);
    expect(server.requests[1]?.body).toMatchObject({
      options: { num_ctx: 8192, temperature: 0.2 },
    });
  });
});
