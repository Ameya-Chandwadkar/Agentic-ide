#!/usr/bin/env node
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  type LlmClient,
  OllamaClient,
  OpenAICompatClient,
  type StrategyMode,
  selectModel,
} from '@localpilot/llm';
import { type AgentEvent, runAgent } from './agent/loop.js';
import { type PolicyMode } from './policy/policy.js';
import type { ApprovalRequest } from './tools/executor.js';
import { Workspace } from './workspace/workspace.js';

const HELP = `localpilot-agent: a coding agent that runs only on local models.

Usage:
  localpilot-agent run <task...> [options]

Options:
  -w, --workspace <dir>   Project folder (default: current directory)
  -m, --model <name>      Model to use (default: best installed coder model)
      --backend <kind>    ollama | openai   (default: ollama)
      --endpoint <url>    Model server URL (default: http://localhost:11434 for ollama)
      --mode <mode>       ask-always | ask-destructive | auto   (default: ask-destructive)
      --max-steps <n>     Step limit (default: 25)
      --num-ctx <n>       Context window in tokens (default: 8192)
      --strategy <s>      envelope | native | auto   (default: envelope)
      --verify <cmd>      Command that must pass before finishing (repeatable; default: auto-detect)
      --no-verify         Skip verification
      --yes               Approve every prompt automatically (dangerous)
      --json              Print events as JSON lines instead of text
  -h, --help              Show this help

Without a TTY, approval prompts are declined unless --yes is given.
Exit codes: 0 done, 1 aborted/failed, 2 usage error.`;

const MODES: readonly PolicyMode[] = ['ask-always', 'ask-destructive', 'auto'];
const STRATEGIES: readonly StrategyMode[] = ['envelope', 'native', 'auto'];

class UsageError extends Error {}

function oneOf<T extends string>(value: string, allowed: readonly T[], flag: string): T {
  const found = allowed.find((a) => a === value);
  if (found === undefined) throw new UsageError(`${flag} must be one of: ${allowed.join(', ')}`);
  return found;
}

function intArg(value: string | undefined, fallback: number, flag: string): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new UsageError(`${flag} must be a positive integer`);
  return n;
}

function describeRequest(req: ApprovalRequest): string {
  if (req.kind === 'command') {
    return `Run command?\n  $ ${req.command}\n  (${req.reason})`;
  }
  return `Apply change to ${req.relPath}${req.isNewFile ? ' (new file)' : ''}?\n${req.diff}\n  (${req.reason})`;
}

function short(text: string, max = 400): string {
  const flat = text.length > max ? `${text.slice(0, max)}…` : text;
  return flat;
}

function printEvent(e: AgentEvent): void {
  const err = (s: string) => process.stderr.write(`${s}\n`);
  switch (e.type) {
    case 'thought':
      err(`[${e.step}] ${e.text}`);
      break;
    case 'tool_call':
      err(`[${e.step}] > ${e.tool} ${short(JSON.stringify(e.args), 200)}`);
      break;
    case 'tool_result':
      err(
        `    ${e.execution.result.ok ? 'ok' : 'FAILED'}: ${short(e.execution.result.output.split('\n')[0] ?? '', 160)}`,
      );
      break;
    case 'verify':
      err(`    verify \`${e.command}\`: ${e.ok ? 'passed' : 'FAILED'}`);
      break;
    case 'warning':
      err(`    warning: ${e.message}`);
      break;
    case 'compaction':
      err(`    context compacted (${e.tokensBefore} -> ${e.tokensAfter} tokens)`);
      break;
    case 'repair':
      err(`    model reply repaired (${e.repair.kind})`);
      break;
    default:
      break;
  }
}

export async function main(argv: readonly string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        workspace: { type: 'string', short: 'w' },
        model: { type: 'string', short: 'm' },
        backend: { type: 'string' },
        endpoint: { type: 'string' },
        mode: { type: 'string' },
        'max-steps': { type: 'string' },
        'num-ctx': { type: 'string' },
        strategy: { type: 'string' },
        verify: { type: 'string', multiple: true },
        'no-verify': { type: 'boolean' },
        yes: { type: 'boolean' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n\n${HELP}\n`);
    return 2;
  }
  const { values, positionals } = parsed;
  if (values.help === true || positionals.length === 0) {
    process.stdout.write(`${HELP}\n`);
    return values.help === true ? 0 : 2;
  }
  const [command, ...rest] = positionals;
  if (command !== 'run' || rest.length === 0) {
    process.stderr.write(`Usage: localpilot-agent run <task...>\n`);
    return 2;
  }

  try {
    const mode = oneOf(values.mode ?? 'ask-destructive', MODES, '--mode');
    const strategy = oneOf(values.strategy ?? 'envelope', STRATEGIES, '--strategy');
    const backend = oneOf(values.backend ?? 'ollama', ['ollama', 'openai'] as const, '--backend');
    const maxSteps = intArg(values['max-steps'], 25, '--max-steps');
    const numCtx = intArg(values['num-ctx'], 8192, '--num-ctx');
    const workspace = await Workspace.open(values.workspace ?? process.cwd());

    const client: LlmClient =
      backend === 'ollama'
        ? new OllamaClient(values.endpoint ? { baseUrl: values.endpoint } : {})
        : new OpenAICompatClient(values.endpoint ? { baseUrl: values.endpoint } : {});

    const requested: string | undefined = values.model;
    const model: string =
      requested !== undefined ? requested : selectModel(await client.listModels()).model;
    const details = await client.show(model).catch(() => undefined);

    const controller = new AbortController();
    process.once('SIGINT', () => {
      process.stderr.write('\nStopping...\n');
      controller.abort();
    });

    const interactive = process.stdin.isTTY && !values.yes;
    const rl = interactive
      ? createInterface({ input: process.stdin, output: process.stderr })
      : undefined;
    const approve = async (req: ApprovalRequest): Promise<boolean> => {
      if (values.yes === true) return true;
      if (!rl) return false;
      const answer = await rl.question(`${describeRequest(req)}\n[y/N] `);
      return /^y(es)?$/i.test(answer.trim());
    };

    const json = values.json === true;
    if (!json) process.stderr.write(`model: ${model} (${client.kind}), mode: ${mode}\n`);

    const result = await runAgent({
      client,
      model,
      workspace,
      task: rest.join(' '),
      mode,
      approve,
      maxSteps,
      numCtx,
      strategy,
      ...(details ? { capabilities: details.capabilities } : {}),
      ...(values['no-verify'] === true
        ? { verifyCommands: [] }
        : values.verify && values.verify.length > 0
          ? { verifyCommands: values.verify }
          : {}),
      signal: controller.signal,
      onEvent: (e) => {
        if (json) {
          if (e.type !== 'model_delta') process.stdout.write(`${JSON.stringify(e)}\n`);
        } else printEvent(e);
      },
    });
    rl?.close();

    if (!json) {
      process.stdout.write(`\n${result.message}\n`);
      if (result.changedFiles.length > 0) {
        process.stderr.write(
          `\nChanged: ${result.changedFiles.join(', ')}` +
            `${result.verified === true ? ' (verified)' : result.verified === false ? ' (verification FAILED)' : ''}\n`,
        );
      }
      process.stderr.write(
        `${result.steps} step(s), ${result.toolCalls} tool call(s), ${result.repairs} repair(s)\n`,
      );
    }
    return result.status === 'done' ? 0 : 1;
  } catch (err) {
    if (err instanceof UsageError) {
      process.stderr.write(`${err.message}\n`);
      return 2;
    }
    process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}

const entry = process.argv[1];
if (entry !== undefined && path.resolve(entry) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err: unknown) => {
      process.stderr.write(`${String(err)}\n`);
      process.exit(1);
    },
  );
}
