import { type ToolSpec, formatZodError } from '@localpilot/llm';
import type { z } from 'zod';
import type { ToolConfig } from '../config.js';
import type { PolicySubject } from '../policy/policy.js';
import type { ProposedFileChange } from '../workspace/change-set.js';
import { PathSafetyError, type Workspace } from '../workspace/workspace.js';

export interface ToolContext {
  workspace: Workspace;
  config: ToolConfig;
  signal?: AbortSignal;
}

export interface ToolResult {
  ok: boolean;
  /** Text fed back to the model; already truncated to fit the context budget. */
  output: string;
  /** Structured details for the UI, logs and handoff packets. */
  data?: Readonly<Record<string, unknown>>;
  /** For write tools: the change to apply. The executor applies it after policy/approval. */
  change?: ProposedFileChange;
}

/** `read`: no side effects. `write`: proposes file changes. `command`: runs a process. */
export type ToolEffect = 'read' | 'write' | 'command';

export type PreparedCall =
  | { ok: false; result: ToolResult }
  | { ok: true; subject: PolicySubject; run: () => Promise<ToolResult> };

/** A tool as seen by the executor: args arrive unvalidated from the model. */
export interface Tool extends ToolSpec {
  readonly effect: ToolEffect;
  /** Validates args and determines what policy must approve before `run`. */
  prepare(rawArgs: unknown, ctx: ToolContext): Promise<PreparedCall>;
}

export interface ToolDefinition<S extends z.ZodType> {
  name: string;
  description: string;
  effect: ToolEffect;
  argsSchema: S;
  /** Policy subject for the call; defaults to `{ kind: 'read' }`. Commands override this. */
  subject?: (args: z.output<S>, ctx: ToolContext) => Promise<PolicySubject>;
  execute: (args: z.output<S>, ctx: ToolContext) => Promise<ToolResult>;
}

export function failure(output: string, data?: Record<string, unknown>): ToolResult {
  return data === undefined ? { ok: false, output } : { ok: false, output, data };
}

/** Turns expected failures (bad paths, missing files) into model-readable results. */
function errorResult(err: unknown): ToolResult {
  if (err instanceof PathSafetyError) return failure(err.message);
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = err.code;
    if (code === 'ENOENT') return failure('No such file or directory.');
    if (code === 'EACCES' || code === 'EPERM') return failure('Permission denied.');
    if (code === 'EISDIR') return failure('Path is a directory.');
  }
  return failure(`Error: ${err instanceof Error ? err.message : String(err)}`);
}

export function defineTool<S extends z.ZodType>(def: ToolDefinition<S>): Tool {
  return {
    name: def.name,
    description: def.description,
    effect: def.effect,
    argsSchema: def.argsSchema,
    async prepare(rawArgs, ctx) {
      const parsed = def.argsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return {
          ok: false,
          result: failure(`Invalid arguments for ${def.name}: ${formatZodError(parsed.error)}`),
        };
      }
      const args = parsed.data;
      let subject: PolicySubject;
      try {
        subject = def.subject ? await def.subject(args, ctx) : { kind: 'read' };
      } catch (err) {
        return { ok: false, result: errorResult(err) };
      }
      return {
        ok: true,
        subject,
        run: async () => {
          try {
            return await def.execute(args, ctx);
          } catch (err) {
            return errorResult(err);
          }
        },
      };
    },
  };
}
