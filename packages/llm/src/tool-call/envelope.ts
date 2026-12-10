import { z } from 'zod';
import type { JsonSchema, ToolDefinition } from '../types.js';

export const THOUGHT_MAX_CHARS = 200;

/** A tool the agent can call: name, description, and the zod schema of its arguments. */
export interface ToolSpec {
  readonly name: string;
  readonly description: string;
  readonly argsSchema: z.ZodType;
}

export type AgentAction =
  { kind: 'tool'; tool: string; args: unknown } | { kind: 'final'; final: string };

/** The one validated output of every model turn. */
export interface ActionEnvelope {
  thought: string;
  action: AgentAction;
}

/** Wire shape the model emits: `{ thought, action: { tool, args } | { final } }`. */
export interface RawEnvelope {
  thought: string;
  action: { tool: string; args: unknown } | { final: string };
}

/**
 * Builds the zod schema for the action envelope: a discriminated union on `tool` over every
 * tool's args schema, or `{ final }` when the task is done.
 */
export function buildEnvelopeSchema(tools: readonly ToolSpec[]): z.ZodType<RawEnvelope> {
  const finalAction = z.object({ final: z.string() });
  const toolActions = tools.map((t) => z.object({ tool: z.literal(t.name), args: t.argsSchema }));
  const [first, ...rest] = toolActions;
  const action =
    first === undefined
      ? finalAction
      : z.union([z.discriminatedUnion('tool', [first, ...rest]), finalAction]);
  return z.object({ thought: z.string().max(THOUGHT_MAX_CHARS), action });
}

export function toActionEnvelope(raw: RawEnvelope): ActionEnvelope {
  const a = raw.action;
  return {
    thought: raw.thought,
    action:
      'final' in a
        ? { kind: 'final', final: a.final }
        : { kind: 'tool', tool: a.tool, args: a.args },
  };
}

/**
 * Converts a zod schema to the JSON schema sent to the model server for constrained decoding.
 * Removes noise that bloats llama.cpp grammars: `$schema`, ±MAX_SAFE_INTEGER bounds that zod adds
 * to `.int()`, and single-member `oneOf`/`anyOf` wrappers.
 */
export function toModelJsonSchema(schema: z.ZodType): JsonSchema {
  const json = z.toJSONSchema(schema, { target: 'draft-7', unrepresentable: 'any' }) as JsonSchema;
  delete json['$schema'];
  return simplify(json) as JsonSchema;
}

function simplify(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(simplify);
  if (typeof node !== 'object' || node === null) return node;
  const obj: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node)) {
    if (
      (k === 'minimum' && v === Number.MIN_SAFE_INTEGER) ||
      (k === 'maximum' && v === Number.MAX_SAFE_INTEGER)
    ) {
      continue;
    }
    obj[k] = simplify(v);
  }
  for (const key of ['oneOf', 'anyOf'] as const) {
    const members = obj[key];
    if (Array.isArray(members) && members.length === 1 && Object.keys(obj).length === 1) {
      return members[0];
    }
  }
  return obj;
}

export function toToolDefinitions(tools: readonly ToolSpec[]): ToolDefinition[] {
  return tools.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: toModelJsonSchema(t.argsSchema),
  }));
}

type ZodIssue = z.ZodError['issues'][number];

/**
 * Short, model-readable summary of zod issues for re-prompting. Union failures ("Invalid input")
 * are expanded into the issues of the most plausible branch, so the model learns e.g. that
 * `action.args.path` must be a string rather than just that `action` is invalid.
 */
export function formatZodError(error: z.ZodError, max = 800): string {
  const text = flattenIssues(error.issues, [])
    .map((i) => `${i.path || '(root)'}: ${i.message}`)
    .join('; ');
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

function flattenIssues(
  issues: readonly ZodIssue[],
  prefix: readonly PropertyKey[],
): { path: string; message: string }[] {
  const out: { path: string; message: string }[] = [];
  for (const issue of issues) {
    const path = [...prefix, ...issue.path];
    if (issue.code === 'invalid_union' && issue.errors.length > 0) {
      out.push(...flattenIssues(pickBranch(issue.errors), path));
    } else {
      out.push({ path: path.map(String).join('.'), message: issue.message });
    }
  }
  return out;
}

/** The branch with the fewest missing-key errors is the one the model was most likely aiming for. */
function pickBranch(branches: readonly (readonly ZodIssue[])[]): readonly ZodIssue[] {
  const missing = (b: readonly ZodIssue[]) =>
    b.filter((i) => i.code === 'invalid_type' && /received undefined/.test(i.message)).length;
  let best = branches[0] ?? [];
  for (const b of branches) if (missing(b) < missing(best)) best = b;
  return best;
}
