import { type ChatMessage, type LlmClient, collectChat } from '@localpilot/llm';

export interface InlineEditInput {
  path: string;
  instruction: string;
  /** The code to rewrite. */
  selection: string;
  /** Text before and after it; only the nearest lines are sent. */
  before: string;
  after: string;
}

const SYSTEM = [
  'You are a code editor. You rewrite ONE selected piece of code according to the instruction.',
  'Reply with ONLY the new code that replaces the selection: no explanation, no markdown fences, no line numbers.',
  'Keep the indentation style and surrounding conventions. Do not repeat the context lines.',
  'If the selection is empty or the instruction asks for new code, reply with just the code to insert.',
].join('\n');

const tail = (text: string, lines: number) => text.split('\n').slice(-lines).join('\n');
const head = (text: string, lines: number) => text.split('\n').slice(0, lines).join('\n');

export function buildInlineEditMessages(input: InlineEditInput): ChatMessage[] {
  const parts = [
    `File: ${input.path}`,
    '',
    'Code before the selection:',
    '<<<BEFORE',
    tail(input.before, 30),
    'BEFORE>>>',
    '',
    'SELECTED CODE (rewrite this):',
    '<<<SELECTION',
    input.selection,
    'SELECTION>>>',
    '',
    'Code after the selection:',
    '<<<AFTER',
    head(input.after, 15),
    'AFTER>>>',
    '',
    `Instruction: ${input.instruction}`,
  ];
  return [
    { role: 'system', content: SYSTEM },
    { role: 'user', content: parts.join('\n') },
  ];
}

/**
 * Turns a raw model reply into replacement text: unwraps a markdown fence (also when the model adds
 * a sentence around it) and matches the selection's trailing newline so the surrounding lines stay put.
 */
export function cleanReplacement(raw: string, selection: string): string {
  let text = raw.replace(/\r\n/g, '\n').replace(/^<think>[\s\S]*?<\/think>\s*/i, '');
  const fenced = /```[\w+-]*\n([\s\S]*?)```/.exec(text);
  if (fenced?.[1] !== undefined) text = fenced[1];
  else text = text.replace(/^```[\w+-]*\n?/, '').replace(/\n?```\s*$/, '');
  // Models like to echo the sentinels back.
  text = text.replace(/^<<<SELECTION\n?/, '').replace(/\n?SELECTION>>>\s*$/, '');
  const hadNewline = selection.endsWith('\n');
  text = text.replace(/\n+$/, '');
  return hadNewline ? `${text}\n` : text;
}

export async function runInlineEdit(opts: {
  client: LlmClient;
  model: string;
  numCtx: number;
  input: InlineEditInput;
  signal?: AbortSignal;
}): Promise<string> {
  const reply = await collectChat(
    opts.client.chat({
      model: opts.model,
      messages: buildInlineEditMessages(opts.input),
      options: { numCtx: Math.min(opts.numCtx, 8192), temperature: 0.1 },
      keepAlive: '10m',
      ...(opts.signal ? { signal: opts.signal } : {}),
    }),
  );
  const out = cleanReplacement(reply.content, opts.input.selection);
  if (out.trim() === '')
    throw new Error('The model returned no code. Try rephrasing the instruction.');
  return out;
}
