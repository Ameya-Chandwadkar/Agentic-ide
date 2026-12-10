#!/usr/bin/env node
// Smoke test against real local model servers. Skips (exit 0) when none is running.
//
//   pnpm llm:smoke
//
// Env:
//   LOCALPILOT_OLLAMA_URL   Ollama endpoint (default http://localhost:11434)
//   LOCALPILOT_OPENAI_URLS  comma-separated OpenAI-compatible endpoints
//                           (default http://localhost:1234 (LM Studio), http://localhost:8080 (llama.cpp))
//   LOCALPILOT_SMOKE_MODEL  model override (must be installed on the server that is tested)
import { z } from 'zod';
import {
  DEFAULT_OLLAMA_BASE_URL,
  OllamaClient,
  OpenAICompatClient,
  collectChat,
  createToolCallStrategy,
  isLlmError,
  runToolCallTurn,
  selectModel,
} from '../dist/index.js';

const TIMEOUT_MS = 180_000;

const backends = [
  new OllamaClient({ baseUrl: process.env.LOCALPILOT_OLLAMA_URL ?? DEFAULT_OLLAMA_BASE_URL }),
  ...(process.env.LOCALPILOT_OPENAI_URLS ?? 'http://localhost:1234,http://localhost:8080')
    .split(',')
    .filter(Boolean)
    .map((baseUrl) => new OpenAICompatClient({ baseUrl, requestTimeoutMs: 3000 })),
];

const tools = [
  {
    name: 'read_file',
    description: 'Read a range of lines from a file in the workspace.',
    argsSchema: z.object({
      path: z.string(),
      start_line: z.number().int().optional(),
      end_line: z.number().int().optional(),
    }),
  },
  {
    name: 'list_dir',
    description: 'List files in a workspace directory.',
    argsSchema: z.object({ path: z.string() }),
  },
];

const log = (msg) => process.stdout.write(`${msg}\n`);

async function smoke(client) {
  const label = `${client.kind} @ ${client.baseUrl}`;
  let models;
  try {
    models = await client.listModels();
  } catch (err) {
    if (isLlmError(err, 'connection') || isLlmError(err, 'timeout')) {
      log(`- ${label}: not running, skipped`);
      return 'skipped';
    }
    throw err;
  }

  log(`\n=== ${label}: ${models.length} model(s): ${models.map((m) => m.name).join(', ')}`);
  const selection = selectModel(models, { override: process.env.LOCALPILOT_SMOKE_MODEL });
  const details = await client.show(selection.model);
  log(
    `model: ${selection.model} (${selection.reason}); capabilities: ${details.capabilities.join(', ')}` +
      (details.contextLength ? `; context ${details.contextLength}` : ''),
  );

  // 1. Plain streaming.
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  let t0 = Date.now();
  let deltas = 0;
  process.stdout.write('stream: ');
  const reply = await collectChat(
    client.chat({
      model: selection.model,
      messages: [{ role: 'user', content: 'Reply with exactly: local model OK' }],
      options: { numCtx: 2048, numPredict: 32 },
      signal,
    }),
    (d) => {
      if (d.type === 'content') {
        deltas++;
        process.stdout.write(d.text);
      }
    },
  );
  log(`\n  ${deltas} deltas in ${Date.now() - t0} ms, stats ${JSON.stringify(reply.stats)}`);
  if (!reply.content.trim()) throw new Error('empty streamed reply');

  // 2. Constrained action envelope (+ native tool calling if the model supports it).
  const modes = details.capabilities.includes('tools') ? ['envelope', 'native'] : ['envelope'];
  for (const mode of modes) {
    const strategy = createToolCallStrategy(tools, { mode });
    t0 = Date.now();
    const result = await runToolCallTurn({
      client,
      model: selection.model,
      strategy,
      messages: [
        {
          role: 'system',
          content: `You are a coding agent working in a repository.\n${strategy.instructions()}`,
        },
        { role: 'user', content: 'Open the file src/index.ts and read lines 1 to 40.' },
      ],
      options: { numCtx: 4096, numPredict: 256 },
      signal,
      onRepair: (e) =>
        log(`  repair: ${e.kind}${'steps' in e ? ` ${e.steps.join(',')}` : ` ${e.error}`}`),
    });
    if (!result.ok)
      throw new Error(`${mode} turn failed: ${result.error}\nraw: ${result.rawReply}`);
    log(
      `${mode}: ${JSON.stringify(result.envelope)} (${result.attempts} attempt(s), ${Date.now() - t0} ms)`,
    );
  }
  return 'passed';
}

let failed = false;
let ran = 0;
for (const client of backends) {
  try {
    if ((await smoke(client)) === 'passed') ran++;
  } catch (err) {
    failed = true;
    log(
      `FAILED ${client.kind} @ ${client.baseUrl}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
log(
  ran === 0 && !failed
    ? '\nNo local model server reachable; smoke test skipped.'
    : `\n${ran} backend(s) passed.`,
);
process.exit(failed ? 1 : 0);
