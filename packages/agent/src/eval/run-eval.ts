#!/usr/bin/env node
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { OllamaClient, OpenAICompatClient, type LlmClient, selectModel } from '@localpilot/llm';
import { runAgent } from '../agent/loop.js';
import { runProcess } from '../process/run-process.js';
import { Workspace } from '../workspace/workspace.js';
import { EVAL_TASKS, type EvalTask } from './tasks.js';

const FIXTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../fixtures');

export interface EvalOutcome {
  id: string;
  passed: boolean;
  status: string;
  steps: number;
  toolCalls: number;
  repairs: number;
  seconds: number;
  note: string;
}

async function npmTest(cwd: string): Promise<{ ok: boolean; output: string }> {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const r = await runProcess({
    file: process.platform === 'win32' ? 'cmd.exe' : npm,
    args:
      process.platform === 'win32' ? ['/d', '/s', '/c', 'npm test --silent'] : ['test', '--silent'],
    cwd,
    timeoutMs: 60_000,
    maxOutputBytes: 64 * 1024,
  });
  return { ok: r.exitCode === 0, output: r.output };
}

export async function runEvalTask(
  task: EvalTask,
  client: LlmClient,
  model: string,
  opts: { maxSteps: number; numCtx: number; log: (s: string) => void },
): Promise<EvalOutcome> {
  const base = await mkdtemp(path.join(tmpdir(), `lp-eval-${task.id}-`));
  const dir = path.join(base, 'ws');
  const started = Date.now();
  try {
    await cp(path.join(FIXTURES, task.fixture), dir, { recursive: true });
    const before = await npmTest(dir);
    if (before.ok)
      throw new Error(`fixture ${task.fixture} already passes; the task is meaningless`);

    const workspace = await Workspace.open(dir);
    const result = await runAgent({
      client,
      model,
      workspace,
      task: task.prompt,
      mode: 'auto',
      maxSteps: opts.maxSteps,
      numCtx: opts.numCtx,
      onEvent: (e) => {
        if (e.type === 'tool_call')
          opts.log(`    [${e.step}] ${e.tool} ${JSON.stringify(e.args).slice(0, 120)}`);
        if (e.type === 'warning') opts.log(`    warning: ${e.message.slice(0, 120)}`);
      },
    });

    const problems: string[] = [];
    for (const rel of task.protectedFiles) {
      const original = await readFile(path.join(FIXTURES, task.fixture, rel));
      const now = await readFile(path.join(dir, rel));
      if (!original.equals(now)) problems.push(`modified protected file ${rel}`);
    }
    const after = await npmTest(dir);
    if (!after.ok) problems.push('tests still fail');
    const read = (rel: string) => readFile(path.join(dir, rel), 'utf8');
    const extra = await task.check?.(read);
    if (extra) problems.push(extra);
    if (result.status !== 'done') problems.push(`agent ${result.reason ?? 'aborted'}`);

    return {
      id: task.id,
      passed: problems.length === 0,
      status: result.status === 'done' ? 'done' : `aborted (${result.reason ?? '?'})`,
      steps: result.steps,
      toolCalls: result.toolCalls,
      repairs: result.repairs,
      seconds: Math.round((Date.now() - started) / 1000),
      note: problems.join('; '),
    };
  } catch (err) {
    return {
      id: task.id,
      passed: false,
      status: 'error',
      steps: 0,
      toolCalls: 0,
      repairs: 0,
      seconds: Math.round((Date.now() - started) / 1000),
      note: err instanceof Error ? err.message : String(err),
    };
  } finally {
    await rm(base, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined);
  }
}

export function formatEvalTable(model: string, outcomes: readonly EvalOutcome[]): string {
  const passed = outcomes.filter((o) => o.passed).length;
  const rows = outcomes.map(
    (o) =>
      `| ${o.id} | ${o.passed ? 'PASS' : 'FAIL'} | ${o.status} | ${o.steps} | ${o.toolCalls} | ${o.repairs} | ${o.seconds}s | ${o.note || ''} |`,
  );
  return [
    `**${model}**: ${passed}/${outcomes.length} passed`,
    '',
    '| Task | Result | Status | Steps | Tool calls | Repairs | Time | Notes |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
    ...rows,
  ].join('\n');
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      model: { type: 'string', short: 'm' },
      backend: { type: 'string' },
      endpoint: { type: 'string' },
      task: { type: 'string', multiple: true },
      'max-steps': { type: 'string' },
      'num-ctx': { type: 'string' },
    },
  });
  const client: LlmClient =
    values.backend === 'openai'
      ? new OpenAICompatClient(values.endpoint ? { baseUrl: values.endpoint } : {})
      : new OllamaClient(values.endpoint ? { baseUrl: values.endpoint } : {});
  const model = values.model ?? selectModel(await client.listModels()).model;
  const tasks = EVAL_TASKS.filter((t) => !values.task || values.task.includes(t.id));
  const log = (s: string) => process.stderr.write(`${s}\n`);

  log(`Eval with ${model} (${client.kind}) on ${tasks.length} task(s)`);
  const outcomes: EvalOutcome[] = [];
  for (const task of tasks) {
    log(`- ${task.id}`);
    const outcome = await runEvalTask(task, client, model, {
      maxSteps: Number(values['max-steps'] ?? 25),
      numCtx: Number(values['num-ctx'] ?? 8192),
      log,
    });
    log(`  ${outcome.passed ? 'PASS' : 'FAIL'} ${outcome.note}`);
    outcomes.push(outcome);
  }
  process.stdout.write(`${formatEvalTable(model, outcomes)}\n`);
  return outcomes.filter((o) => o.passed).length >= Math.ceil(outcomes.length * 0.6) ? 0 : 1;
}

const entry = process.argv[1];
if (entry !== undefined && path.resolve(entry) === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => process.exit(code),
    (err: unknown) => {
      process.stderr.write(`${String(err)}\n`);
      process.exit(1);
    },
  );
}
