import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { ModelRoleSchema, PolicyModeSchema, type Settings } from '@localpilot/protocol';
import { z } from 'zod';
import type { ToolConfig } from './config.js';

export const PROJECT_CONFIG_FILE = '.localpilot.json';

const commandList = z.array(z.string().trim().min(1).max(500)).max(50);

/**
 * What a project may configure. The model server address is deliberately NOT here: a repository
 * you clone must not be able to point the agent at another machine.
 */
const fields = {
  /** Commands that must pass before the agent may finish (e.g. `["pnpm test", "pnpm lint"]`). */
  verify: commandList.max(10),
  /** Extra gitignore-style patterns hidden from the explorer, search and the agent. */
  ignore: z.array(z.string().trim().min(1).max(300)).max(500),
  /** Command prefixes that run without asking (e.g. `["pnpm test", "cargo check"]`). */
  allowCommands: commandList,
  model: z.string().trim().min(1),
  roles: z.partialRecord(ModelRoleSchema, z.string().trim().min(1)),
  mode: PolicyModeSchema,
  numCtx: z.number().int().min(512).max(262_144),
  maxSteps: z.number().int().min(1).max(200),
  budgetGb: z.number().min(0).max(1024),
  usePlanner: z.boolean(),
  useReviewer: z.boolean(),
  insight: z.boolean(),
  /** Embedding model for semantic search, e.g. `nomic-embed-text`. */
  embeddingModel: z.string().trim().min(1),
  /** Default timeout of a terminal command, in seconds. */
  commandTimeoutSeconds: z.number().int().min(1).max(3600),
} as const;

export type ProjectConfigKey = keyof typeof fields;
export const PROJECT_CONFIG_KEYS = Object.keys(fields) as ProjectConfigKey[];

export interface LoadedProjectConfig {
  /** Absolute path of the file, when one exists. */
  path?: string;
  /** Problems that were skipped; shown to the user, never fatal. */
  warnings: string[];
  /** Applied as the starting settings (flags and the UI still override them). */
  settings: Partial<Settings>;
  /** Re-read for every task. */
  tools: Partial<ToolConfig>;
  /** Patterns for the explorer and file watcher. */
  ignore: string[];
  /** Commands the project makes run without asking; listed to the user on load. */
  autoRun: string[];
}

const EMPTY: LoadedProjectConfig = {
  warnings: [],
  settings: {},
  tools: {},
  ignore: [],
  autoRun: [],
};

/**
 * Reads `<workspace>/.localpilot.json`. A missing file is normal. A broken file or a bad field
 * never stops the agent: each field is validated on its own, bad ones are skipped with a warning
 * and the rest still apply.
 */
export async function loadProjectConfig(workspaceRoot: string): Promise<LoadedProjectConfig> {
  const file = path.join(workspaceRoot, PROJECT_CONFIG_FILE);
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { ...EMPTY, warnings: [] };
    return {
      ...EMPTY,
      path: file,
      warnings: [`Cannot read ${PROJECT_CONFIG_FILE}: ${(err as Error).message}`],
    };
  }
  return parseProjectConfig(text, file);
}

export function parseProjectConfig(text: string, file?: string): LoadedProjectConfig {
  const out: LoadedProjectConfig = {
    ...(file ? { path: file } : {}),
    warnings: [],
    settings: {},
    tools: {},
    ignore: [],
    autoRun: [],
  };
  let raw: unknown;
  try {
    raw = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (err) {
    out.warnings.push(
      `${PROJECT_CONFIG_FILE} is not valid JSON (${(err as Error).message}); ignoring it.`,
    );
    return out;
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    out.warnings.push(`${PROJECT_CONFIG_FILE} must contain a JSON object; ignoring it.`);
    return out;
  }

  const valid: Partial<Record<ProjectConfigKey, unknown>> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key === '$schema') continue;
    if (!(key in fields)) {
      const hint =
        key === 'endpoint' || key === 'backend'
          ? ' (the model server cannot be set from a project file)'
          : '';
      out.warnings.push(`${PROJECT_CONFIG_FILE}: unknown setting "${key}"${hint}.`);
      continue;
    }
    const parsed = fields[key as ProjectConfigKey].safeParse(value);
    if (parsed.success) valid[key as ProjectConfigKey] = parsed.data;
    else {
      const why = parsed.error.issues[0]?.message ?? 'invalid value';
      out.warnings.push(`${PROJECT_CONFIG_FILE}: "${key}" skipped (${why}).`);
    }
  }

  const settings: Partial<Settings> = {};
  if (valid.verify) settings.verifyCommands = valid.verify as string[];
  if (valid.model) settings.model = valid.model as string;
  if (valid.roles) settings.roles = valid.roles as Settings['roles'];
  if (valid.mode) settings.mode = valid.mode as Settings['mode'];
  if (valid.numCtx) settings.numCtx = valid.numCtx as number;
  if (valid.maxSteps) settings.maxSteps = valid.maxSteps as number;
  if (valid.budgetGb !== undefined) settings.budgetGb = valid.budgetGb as number;
  if (valid.usePlanner !== undefined) settings.usePlanner = valid.usePlanner as boolean;
  if (valid.useReviewer !== undefined) settings.useReviewer = valid.useReviewer as boolean;
  if (valid.insight !== undefined) settings.insight = valid.insight as boolean;
  if (valid.embeddingModel) settings.embeddingModel = valid.embeddingModel as string;
  out.settings = settings;

  if (valid.ignore) {
    out.ignore = valid.ignore as string[];
    out.tools.ignoredPaths = out.ignore;
  }
  if (valid.allowCommands) out.tools.allowCommands = valid.allowCommands as string[];
  if (valid.commandTimeoutSeconds) {
    out.tools.commandTimeoutMs = (valid.commandTimeoutSeconds as number) * 1000;
  }
  out.autoRun = [
    ...((valid.verify as string[] | undefined) ?? []),
    ...((valid.allowCommands as string[] | undefined) ?? []),
  ];
  return out;
}

/** Template written by the `init` helper and shown in the docs. */
export const PROJECT_CONFIG_EXAMPLE = {
  verify: ['pnpm test'],
  ignore: ['dist/', 'coverage/', '*.log'],
  allowCommands: ['pnpm test', 'pnpm lint', 'pnpm typecheck'],
  maxSteps: 25,
} as const;
