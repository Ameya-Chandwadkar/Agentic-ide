import type { CollectedChat } from '../collect.js';
import type { ChatMessage, ChatRequest, JsonSchema } from '../types.js';
import {
  type ActionEnvelope,
  type RawEnvelope,
  THOUGHT_MAX_CHARS,
  type ToolSpec,
  buildEnvelopeSchema,
  formatZodError,
  toActionEnvelope,
  toModelJsonSchema,
  toToolDefinitions,
} from './envelope.js';
import { type RepairStep, parseJsonLenient } from './json-repair.js';
import type { z } from 'zod';

export type ParseOutcome =
  | { ok: true; envelope: ActionEnvelope; repairs: RepairStep[] }
  | { ok: false; error: string; repairs: RepairStep[] };

/**
 * How tools are presented to the model and how its reply becomes an {@link ActionEnvelope}.
 * `envelope`: JSON-schema constrained decoding of `{thought, action}` (works with any model).
 * `native`: the server's tool-calling API (models with the `tools` capability).
 */
export interface ToolCallStrategy {
  readonly kind: 'envelope' | 'native';
  readonly tools: readonly ToolSpec[];
  /** Text to add to the system prompt explaining how to respond. */
  instructions(): string;
  /** `format` / `tools` fields to merge into the chat request. */
  requestFields(): Pick<ChatRequest, 'format' | 'tools'>;
  /** Validates a completed reply. */
  parse(reply: CollectedChat): ParseOutcome;
  /** Messages to append so the model can correct an invalid reply. */
  repairMessages(reply: CollectedChat, error: string): ChatMessage[];
}

export type StrategyMode = 'auto' | 'envelope' | 'native';

/** Picks native tool calling when the model reports the `tools` capability (or when forced). */
export function createToolCallStrategy(
  tools: readonly ToolSpec[],
  opts: { mode?: StrategyMode; capabilities?: readonly string[] } = {},
): ToolCallStrategy {
  const mode = opts.mode ?? 'auto';
  const native =
    mode === 'native' || (mode === 'auto' && (opts.capabilities ?? []).includes('tools'));
  return native ? new NativeToolStrategy(tools) : new EnvelopeStrategy(tools);
}

/** Parses + validates envelope JSON text, applying deterministic repairs. */
function parseEnvelopeText(text: string, schema: z.ZodType<RawEnvelope>): ParseOutcome {
  const json = parseJsonLenient(text);
  const repairs = [...json.steps];
  if (!json.ok) return { ok: false, error: json.error, repairs };

  let value = json.value;
  if (
    typeof value === 'object' &&
    value !== null &&
    'thought' in value &&
    typeof value.thought === 'string' &&
    value.thought.length > THOUGHT_MAX_CHARS
  ) {
    value = { ...value, thought: value.thought.slice(0, THOUGHT_MAX_CHARS) };
    repairs.push('truncate_thought');
  }

  const result = schema.safeParse(value);
  if (!result.success) {
    return {
      ok: false,
      error: `Schema validation failed: ${formatZodError(result.error)}`,
      repairs,
    };
  }
  return { ok: true, envelope: toActionEnvelope(result.data), repairs };
}

function describeTools(tools: readonly ToolSpec[]): string {
  return tools
    .map(
      (t) =>
        `- ${t.name}: ${t.description}\n  args schema: ${JSON.stringify(toModelJsonSchema(t.argsSchema))}`,
    )
    .join('\n');
}

export class EnvelopeStrategy implements ToolCallStrategy {
  readonly kind = 'envelope' as const;
  readonly schema: z.ZodType<RawEnvelope>;
  readonly jsonSchema: JsonSchema;

  constructor(readonly tools: readonly ToolSpec[]) {
    this.schema = buildEnvelopeSchema(tools);
    this.jsonSchema = toModelJsonSchema(this.schema);
  }

  instructions(): string {
    return [
      'Reply with exactly one JSON object and nothing else (no prose, no code fences).',
      `To call a tool: {"thought": "<why, max ${THOUGHT_MAX_CHARS} chars>", "action": {"tool": "<tool name>", "args": {...}}}`,
      'When the task is complete: {"thought": "...", "action": {"final": "<answer for the user>"}}',
      'Call one tool per reply.',
      this.tools.length > 0
        ? `Available tools:\n${describeTools(this.tools)}`
        : 'No tools are available.',
    ].join('\n');
  }

  requestFields(): Pick<ChatRequest, 'format' | 'tools'> {
    return { format: this.jsonSchema };
  }

  parse(reply: CollectedChat): ParseOutcome {
    if (reply.content.trim() === '') return { ok: false, error: 'Empty reply.', repairs: [] };
    return parseEnvelopeText(reply.content, this.schema);
  }

  repairMessages(reply: CollectedChat, error: string): ChatMessage[] {
    return [
      { role: 'assistant', content: reply.content },
      {
        role: 'user',
        content:
          `Your previous reply was invalid: ${error}\n` +
          'Reply again with ONLY one JSON object matching this JSON schema (no prose, no code fences):\n' +
          JSON.stringify(this.jsonSchema),
      },
    ];
  }
}

export class NativeToolStrategy implements ToolCallStrategy {
  readonly kind = 'native' as const;
  private readonly envelopeSchema: z.ZodType<RawEnvelope>;

  constructor(readonly tools: readonly ToolSpec[]) {
    this.envelopeSchema = buildEnvelopeSchema(tools);
  }

  instructions(): string {
    return [
      'Use the provided tools. Call exactly one tool per reply, with a one-sentence reason as text.',
      'When the task is complete, reply with plain text (no tool call) containing the final answer for the user.',
    ].join('\n');
  }

  requestFields(): Pick<ChatRequest, 'format' | 'tools'> {
    return { tools: toToolDefinitions(this.tools) };
  }

  parse(reply: CollectedChat): ParseOutcome {
    const content = reply.content.trim();
    const call = reply.toolCalls[0];

    if (call === undefined) {
      // Some models write the envelope as text even in native mode; accept it if it validates.
      if (content.startsWith('{') || content.startsWith('```')) {
        return parseEnvelopeText(content, this.envelopeSchema);
      }
      if (content === '') {
        return {
          ok: false,
          error: 'Empty reply: call a tool or give a final answer.',
          repairs: [],
        };
      }
      return {
        ok: true,
        envelope: { thought: '', action: { kind: 'final', final: content } },
        repairs: [],
      };
    }

    const spec = this.tools.find((t) => t.name === call.name);
    if (!spec) {
      const names = this.tools.map((t) => t.name).join(', ');
      return {
        ok: false,
        error: `Unknown tool "${call.name}". Available tools: ${names}.`,
        repairs: [],
      };
    }

    const repairs: RepairStep[] = [];
    let args = call.arguments;
    if (typeof args === 'string') {
      const json = parseJsonLenient(args);
      repairs.push(...json.steps);
      if (!json.ok)
        return { ok: false, error: `Arguments for ${call.name}: ${json.error}`, repairs };
      args = json.value;
    }
    const parsed = spec.argsSchema.safeParse(args);
    if (!parsed.success) {
      return {
        ok: false,
        error: `Invalid arguments for ${call.name}: ${formatZodError(parsed.error)}`,
        repairs,
      };
    }

    let thought = content;
    if (thought.length > THOUGHT_MAX_CHARS) {
      thought = thought.slice(0, THOUGHT_MAX_CHARS);
      repairs.push('truncate_thought');
    }
    return {
      ok: true,
      envelope: { thought, action: { kind: 'tool', tool: call.name, args: parsed.data } },
      repairs,
    };
  }

  repairMessages(reply: CollectedChat, error: string): ChatMessage[] {
    if (reply.toolCalls.length === 0) {
      return [
        { role: 'assistant', content: reply.content },
        { role: 'user', content: `Your previous reply was invalid: ${error} Try again.` },
      ];
    }
    // Every tool call must be answered before the conversation can continue.
    return [
      { role: 'assistant', content: reply.content, toolCalls: reply.toolCalls },
      ...reply.toolCalls.map((c): ChatMessage => ({
        role: 'tool',
        toolCallId: c.id,
        toolName: c.name,
        content: `Error: ${error} Fix the call and try again.`,
      })),
    ];
  }
}
