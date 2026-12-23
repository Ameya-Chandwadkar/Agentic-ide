#!/usr/bin/env node
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  type LlmClient,
  MODEL_ROLES,
  type ModelRole,
  ModelRouter,
  type RoleMap,
  OllamaClient,
  OpenAICompatClient,
  type StrategyMode,
  selectModel,
} from '@localpilot/llm';
import { type AgentEvent } from './agent/loop.js';
import { type PipelineEvent, runPipeline } from './agent/pipeline.js';
import { loadProjectConfig } from './project-config.js';
import { readyLine, startServer } from './server/server.js';
import { Explainer } from './insight/explainer.js';
import { FileSessionLog, ensureLocalpilotDir, newSessionId } from './session/session-log.js';
import { type PolicyMode } from './policy/policy.js';
import type { ApprovalRequest } from './tools/executor.js';
import { Workspace } from './workspace/workspace.js';

const HELP = `localpilot-agent: a coding agent that runs only on local models.

Usage:
  localpilot-agent run <task...> [options]
  localpilot-agent serve [-w dir] [--port n]   IDE sidecar (WebSocket on 127.0.0.1; token via LOCALPILOT_TOKEN)

Options:
  -w, --workspace <dir>   Project folder (default: current directory)
  -m, --model <name>      Model for all roles (default: best installed coder model that fits RAM)
      --models <list>     Per-role models, e.g. planner=qwen3:8b,coder=qwen2.5-coder:7b,reviewer=qwen3:8b,explainer=llama3.2:3b
      --budget-gb <n>     Memory budget for loaded models (default: half of RAM, max 10)
      --insight           Print a what/how/why note beside each change (uses the explainer model)
      --no-session-log    Do not write .localpilot/sessions/<id>.jsonl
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

function parseRoleModels(spec: string | undefined): Partial<Record<ModelRole, string>> {
  const out: Partial<Record<ModelRole, string>> = {};
  if (spec === undefined || spec.trim() === '') return out;
  for (const part of spec.split(',')) {
    const [role, ...rest] = part.split('=');
    const name = rest.join('=').trim();
    const found = MODEL_ROLES.find((r) => r === role?.trim());
    if (found === undefined || name === '') {
      throw new UsageError(
        `--models expects role=model pairs (roles: ${MODEL_ROLES.join(', ')}), got "${part}"`,
      );
    }
    out[found] = name;
  }
  return out;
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

function printEvent(e: PipelineEvent | AgentEvent): void {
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
    case 'phase':
      err(
        `== ${e.role}: ${e.model}${e.shared ? ' (shared)' : ''}${e.fallbackFrom ? ` (fallback from ${e.fallbackFrom})` : ''}`,
      );
      break;
    case 'router':
      if (e.event.type === 'model_swap' && e.event.phase === 'start')
        err(`    loading ${e.event.model}...`);
      if (e.event.type === 'model_swap' && e.event.phase === 'done')
        err(`    loaded ${e.event.model} in ${Math.round((e.event.ms ?? 0) / 100) / 10}s`);
      if (e.event.type === 'model_fallback')
        err(
          `    warning: ${e.event.wanted} unavailable (${e.event.reason}); using ${e.event.using}`,
        );
      break;
    case 'handoff':
      err(
        `    handoff ${e.packet.from_role ?? 'user'} -> ${e.packet.to_role} (${e.tokens} tokens)`,
      );
      break;
    case 'repair':
      err(`    model reply repaired (${e.repair.kind})`);
      break;
    default:
      break;
  }
}

/** `serve`: the IDE sidecar. Prints one READY line on stdout, then runs until stdin closes or a signal arrives. */
async function serve(values: {
  workspace?: string;
  port?: string;
  backend?: string;
  endpoint?: string;
  model?: string;
}): Promise<number> {
  const workspace = await Workspace.open(values.workspace ?? process.cwd());
  const port = values.port === undefined ? 0 : intArg(values.port, 0, '--port');
  const token = process.env.LOCALPILOT_TOKEN;
  const backend = oneOf(values.backend ?? 'ollama', ['ollama', 'openai'] as const, '--backend');
  const server = await startServer({
    workspace,
    port,
    ...(token ? { token } : {}),
    initialSettings: {
      backend,
      ...(values.endpoint ? { endpoint: values.endpoint } : {}),
      ...(values.model ? { model: values.model } : {}),
    },
  });
  process.stdout.write(`${readyLine(server, workspace.root)}\n`);
  await new Promise<void>((resolve) => {
    const stop = () => resolve();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    // The Tauri shell owns our stdin: when it exits the pipe closes and we must not linger.
    process.stdin.on('end', stop);
    process.stdin.on('close', stop);
    process.stdin.resume();
  });
  await server.close();
  return 0;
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
        models: { type: 'string' },
        port: { type: 'string' },
        'budget-gb': { type: 'string' },
        insight: { type: 'boolean' },
        'no-session-log': { type: 'boolean' },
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
  if (command === 'serve') return serve(values);
  if (command !== 'run' || rest.length === 0) {
    process.stderr.write(`Usage: localpilot-agent run <task...> | serve\n`);
    return 2;
  }

  try {
    const workspace = await Workspace.open(values.workspace ?? process.cwd());
    // Flags beat `.localpilot.json`, which beats the built-in defaults.
    const project = await loadProjectConfig(workspace.root);
    for (const w of project.warnings) process.stderr.write(`warning: ${w}\n`);
    const mode = oneOf(values.mode ?? project.settings.mode ?? 'ask-destructive', MODES, '--mode');
    const strategy = oneOf(values.strategy ?? 'envelope', STRATEGIES, '--strategy');
    const backend = oneOf(values.backend ?? 'ollama', ['ollama', 'openai'] as const, '--backend');
    const maxSteps = intArg(values['max-steps'], project.settings.maxSteps ?? 25, '--max-steps');
    const numCtx = intArg(values['num-ctx'], project.settings.numCtx ?? 8192, '--num-ctx');
    const perRole = { ...project.settings.roles, ...parseRoleModels(values.models) };

    const client: LlmClient =
      backend === 'ollama'
        ? new OllamaClient(values.endpoint ? { baseUrl: values.endpoint } : {})
        : new OpenAICompatClient(values.endpoint ? { baseUrl: values.endpoint } : {});

    const requested: string | undefined = values.model ?? project.settings.model;
    const installed = await client.listModels();
    const budgetBytes =
      values['budget-gb'] === undefined
        ? undefined
        : intArg(values['budget-gb'], 1, '--budget-gb') * 1024 ** 3;
    const model: string =
      requested !== undefined
        ? selectModel(installed, { override: requested }).model
        : selectModel(installed, budgetBytes === undefined ? {} : { maxSizeBytes: budgetBytes })
            .model;
    const roles: RoleMap = {};
    for (const role of MODEL_ROLES) {
      roles[role] = { model: perRole[role] ?? model, numCtx: role === 'explainer' ? 4096 : numCtx };
    }
    const router = new ModelRouter({
      client,
      roles,
      ...(budgetBytes === undefined ? {} : { budgetBytes }),
    });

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

    const sessionId = newSessionId();
    const log =
      values['no-session-log'] === true
        ? undefined
        : new FileSessionLog(await ensureLocalpilotDir(workspace.root), sessionId);

    const explainer =
      values.insight === true
        ? new Explainer({
            client,
            acquire: async (signal) => router.acquire('explainer', signal),
            onInsight: (i) => {
              if (json) process.stdout.write(`${JSON.stringify({ type: 'insight', ...i })}\n`);
              else {
                const where = i.where
                  .map((w) => `${w.path}${w.start_line ? `:${w.start_line}` : ''}`)
                  .join(', ');
                process.stderr.write(
                  `    insight${where ? ` [${where}]` : ''}\n      what: ${i.what}\n      how:  ${i.how}\n      why:  ${i.why}\n`,
                );
              }
            },
            onNotice: (m) => process.stderr.write(`    ${m}\n`),
          })
        : undefined;

    const result = await runPipeline({
      client,
      router,
      workspace,
      task: rest.join(' '),
      mode,
      approve,
      maxSteps,
      strategy,
      ...(log ? { log } : {}),
      config: project.tools,
      ...(values['no-verify'] === true
        ? { verifyCommands: [] }
        : values.verify && values.verify.length > 0
          ? { verifyCommands: values.verify }
          : project.settings.verifyCommands
            ? { verifyCommands: project.settings.verifyCommands }
            : {}),
      signal: controller.signal,
      onEvent: (e) => {
        explainer?.push(e);
        if (json) {
          if (e.type !== 'model_delta') process.stdout.write(`${JSON.stringify(e)}\n`);
        } else printEvent(e);
      },
    });
    explainer?.stop();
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
