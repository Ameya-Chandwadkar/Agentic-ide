import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  HANDOFF_MAX_TOKENS,
  type HandoffNotes,
  type HandoffPacket,
  type LineRange,
  type ModelRole,
  type PlanStep,
} from '@localpilot/protocol';
import { estimateTokens } from '../context/context.js';
import { extractSymbols } from '../context/repo-map.js';
import type { Workspace } from '../workspace/workspace.js';
import type { AgentEvent } from './loop.js';

const short = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Plain-text plan lines ("1. ...", "- ...") to structured steps. */
export function parsePlan(text: string, max = 8): PlanStep[] {
  const steps: PlanStep[] = [];
  for (const line of text.split('\n')) {
    const m = /^\s*(?:\d+[.)]|[-*•])\s+(\S.*?)\s*$/.exec(line);
    if (m?.[1] && steps.length < max) {
      steps.push({ id: steps.length + 1, text: short(m[1], 200), status: 'pending' });
    }
  }
  if (steps.length === 0 && text.trim() !== '') {
    steps.push({ id: 1, text: short(text.trim().replace(/\s+/g, ' '), 280), status: 'pending' });
  }
  return steps;
}

/**
 * Collects, deterministically from the event stream, everything a handoff needs: files read and
 * changed (with line ranges), recent errors and the latest verification result. No model involved.
 */
export class HandoffTracker {
  readonly filesRead = new Set<string>();
  readonly touched = new Map<string, { summary: string; ranges: LineRange[] }>();
  readonly errors: string[] = [];
  lastVerify: HandoffPacket['last_verify_result'] = null;

  observe(e: AgentEvent): void {
    switch (e.type) {
      case 'tool_call': {
        const p = pathArg(e.args);
        if (e.tool === 'read_file' && p) this.filesRead.add(p);
        break;
      }
      case 'diff_proposed': {
        const prev = this.touched.get(e.relPath);
        const plus = (e.diff.match(/^\+(?!\+\+)/gm) ?? []).length;
        const minus = (e.diff.match(/^-(?!--)/gm) ?? []).length;
        const summary = e.isNewFile ? `created (+${plus} lines)` : `+${plus} -${minus} lines`;
        this.touched.set(e.relPath, {
          summary: prev ? `${prev.summary}; ${summary}` : summary,
          ranges: [...(prev?.ranges ?? []), ...e.lineRanges],
        });
        break;
      }
      case 'tool_result': {
        if (!e.execution.result.ok && e.execution.approval !== 'declined') {
          this.pushError(`${e.execution.tool}: ${firstLine(e.execution.result.output)}`);
        }
        break;
      }
      case 'verify': {
        this.lastVerify = {
          ok: e.ok,
          command: e.command,
          summary: short(e.ok ? 'passed' : lastLines(e.output, 6), 400),
        };
        if (!e.ok) this.pushError(`verify \`${e.command}\`: ${lastLine(e.output)}`);
        break;
      }
      default:
        break;
    }
  }

  /** Resolved problems are forgotten once verification passes. */
  clearErrorsIfVerified(): void {
    if (this.lastVerify?.ok) this.errors.length = 0;
  }

  private pushError(msg: string): void {
    this.errors.push(short(msg, 220));
    if (this.errors.length > 5) this.errors.shift();
  }
}

function pathArg(args: unknown): string | undefined {
  if (
    typeof args === 'object' &&
    args !== null &&
    'path' in args &&
    typeof args.path === 'string'
  ) {
    return args.path;
  }
  return undefined;
}
const firstLine = (s: string) => s.split('\n').find((l) => l.trim() !== '') ?? '';
/** Last meaningful output line (skips blanks and the tool's own `[exit code …]` footer). */
const lastLine = (s: string) =>
  s
    .split('\n')
    .filter((l) => l.trim() !== '' && !/^\[exit code /.test(l))
    .at(-1) ?? '';
const lastLines = (s: string, n: number) => s.trimEnd().split('\n').slice(-n).join('\n');

export interface HandoffInput {
  from: ModelRole | null;
  to: ModelRole;
  task: string;
  plan: PlanStep[];
  tracker: HandoffTracker;
  workspace: Workspace;
  /** Facts the outgoing model wrote (optional); deterministic text is used when absent. */
  notes?: HandoffNotes;
  nextInstruction?: string;
  extraErrors?: readonly string[];
  now?: () => Date;
}

const DEFAULT_INSTRUCTION: Record<ModelRole, string> = {
  planner: 'Explore the code and write a short numbered plan. Do not edit anything.',
  coder: 'Carry out the plan with edit_diff / write_file, then give the final answer.',
  reviewer:
    'Review the changes against the task. Answer "APPROVE" or "ISSUES:" followed by concrete problems.',
  explainer: 'Explain the change briefly.',
};

/** Symbols declared in the touched files, so the next model knows the names without re-reading. */
async function symbolsOf(ws: Workspace, paths: Iterable<string>, max: number): Promise<string[]> {
  const out: string[] = [];
  for (const rel of paths) {
    try {
      const { abs } = await ws.resolve(rel);
      const text = (await readFile(abs, 'utf8')).replace(/\r\n/g, '\n');
      for (const sym of extractSymbols(rel, text, 6)) out.push(`${rel}: ${sym.trim()}`);
    } catch {
      /* deleted or unreadable: skip */
    }
    if (out.length >= max) break;
  }
  return out.slice(0, max);
}

export async function buildHandoff(input: HandoffInput): Promise<HandoffPacket> {
  const { tracker } = input;
  const changed = [...tracker.touched.keys()].sort();
  const errors = [...tracker.errors, ...(input.extraErrors ?? [])];
  return {
    version: 1,
    from_role: input.from,
    to_role: input.to,
    task: input.task,
    goal: short(input.task.split('\n')[0] ?? input.task, 240),
    plan: input.plan,
    files_touched: changed.map((p) => {
      const t = tracker.touched.get(p);
      return {
        path: p,
        change_summary: t?.summary ?? '',
        line_ranges: mergeRanges(t?.ranges ?? []),
      };
    }),
    files_read: [...tracker.filesRead].filter((p) => !tracker.touched.has(p)).sort(),
    key_symbols: await symbolsOf(input.workspace, changed, 12),
    decisions_and_constraints: input.notes?.decisions_and_constraints ?? [],
    open_errors: errors,
    last_verify_result: tracker.lastVerify,
    next_instruction:
      input.notes?.next_instruction ?? input.nextInstruction ?? DEFAULT_INSTRUCTION[input.to],
    created_at: (input.now?.() ?? new Date()).toISOString(),
  };
}

export function mergeRanges(ranges: readonly LineRange[]): LineRange[] {
  const sorted = [...ranges].sort((a, b) => a.start - b.start);
  const out: LineRange[] = [];
  for (const r of sorted) {
    const last = out.at(-1);
    if (last && r.start <= last.end + 1) last.end = Math.max(last.end, r.end);
    else out.push({ ...r });
  }
  return out;
}

export interface RenderedHandoff {
  text: string;
  tokens: number;
  /** The packet after any trimming needed to fit the budget (what the model actually sees). */
  packet: HandoffPacket;
}

function renderText(p: HandoffPacket): string {
  const lines: string[] = [
    `# Handoff: ${p.from_role ?? 'user'} -> ${p.to_role}`,
    `Task: ${p.task}`,
  ];
  if (p.goal && p.goal !== p.task) lines.push(`Goal: ${p.goal}`);
  if (p.plan.length > 0) {
    lines.push('Plan:');
    for (const s of p.plan) lines.push(`  ${s.id}. [${s.status}] ${s.text}`);
  }
  if (p.files_touched.length > 0) {
    lines.push('Files changed:');
    for (const f of p.files_touched) {
      const r = f.line_ranges
        .map((x) => (x.start === x.end ? `${x.start}` : `${x.start}-${x.end}`))
        .join(', ');
      lines.push(`  ${f.path} (${f.change_summary}${r ? `; lines ${r}` : ''})`);
    }
  }
  if (p.files_read.length > 0) lines.push(`Already read: ${p.files_read.join(', ')}`);
  if (p.key_symbols.length > 0)
    lines.push(`Key symbols:\n${p.key_symbols.map((s) => `  ${s}`).join('\n')}`);
  if (p.decisions_and_constraints.length > 0) {
    lines.push(
      `Decisions and constraints:\n${p.decisions_and_constraints.map((s) => `  - ${s}`).join('\n')}`,
    );
  }
  if (p.open_errors.length > 0)
    lines.push(`Open errors:\n${p.open_errors.map((s) => `  - ${s}`).join('\n')}`);
  if (p.last_verify_result) {
    const v = p.last_verify_result;
    lines.push(
      `Last check${v.command ? ` (${v.command})` : ''}: ${v.ok ? 'PASSED' : `FAILED: ${v.summary}`}`,
    );
  }
  lines.push(`Your instruction (${p.to_role}): ${p.next_instruction}`);
  return lines.join('\n');
}

/**
 * Renders the packet for the incoming model, trimming the least important parts until it fits
 * `maxTokens` (default 1500). The task, plan, changed files and instruction are kept longest.
 */
export function renderHandoff(
  packet: HandoffPacket,
  maxTokens = HANDOFF_MAX_TOKENS,
): RenderedHandoff {
  let p: HandoffPacket = structuredClone(packet);
  const fits = () => estimateTokens(renderText(p)) <= maxTokens;
  const steps: ((q: HandoffPacket) => void)[] = [
    (q) => (q.files_read = q.files_read.slice(0, 10)),
    (q) => (q.key_symbols = q.key_symbols.slice(0, 8)),
    (q) => (q.plan = q.plan.map((s) => ({ ...s, text: short(s.text, 120) }))),
    (q) => (q.open_errors = q.open_errors.slice(-3).map((e) => short(e, 140))),
    (q) =>
      (q.last_verify_result = q.last_verify_result && {
        ...q.last_verify_result,
        summary: short(q.last_verify_result.summary, 160),
      }),
    (q) => (q.files_read = []),
    (q) => (q.key_symbols = q.key_symbols.slice(0, 3)),
    (q) =>
      (q.decisions_and_constraints = q.decisions_and_constraints
        .slice(0, 3)
        .map((d) => short(d, 120))),
    (q) =>
      (q.files_touched = q.files_touched
        .slice(0, 12)
        .map((f) => ({ ...f, line_ranges: f.line_ranges.slice(0, 3) }))),
    (q) => (q.key_symbols = []),
    (q) => (q.plan = q.plan.slice(0, 5)),
    (q) => (q.task = short(q.task, 600)),
    (q) => (q.files_touched = q.files_touched.slice(0, 5)),
    (q) => (q.next_instruction = short(q.next_instruction, 300)),
  ];
  for (const step of steps) {
    if (fits()) break;
    step(p);
  }
  let text = renderText(p);
  if (estimateTokens(text) > maxTokens) {
    // Pathological input: hard cut, keeping the end (the instruction).
    text = `${text.slice(0, maxTokens * 4 - 200)}\n[handoff truncated]\n${text.split('\n').at(-1) ?? ''}`;
    p = { ...p, task: short(p.task, 200) };
  }
  return { text, tokens: estimateTokens(text), packet: p };
}

/** Numbered excerpts of the changed line ranges (+3 lines of context), capped in size. */
export async function readExcerpts(
  workspace: Workspace,
  packet: HandoffPacket,
  maxChars = 2400,
): Promise<string> {
  const parts: string[] = [];
  let used = 0;
  for (const f of packet.files_touched) {
    try {
      const { abs } = await workspace.resolve(f.path);
      const lines = (await readFile(abs, 'utf8')).replace(/\r\n/g, '\n').split('\n');
      for (const r of f.line_ranges.slice(0, 3)) {
        const start = Math.max(1, r.start - 3);
        const end = Math.min(lines.length, r.end + 3, start + 40);
        const body = lines
          .slice(start - 1, end)
          .map((l, i) => `${String(start + i).padStart(4)} | ${short(l, 160)}`)
          .join('\n');
        const block = `${path.posix.normalize(f.path)} lines ${start}-${end}:\n${body}`;
        if (used + block.length > maxChars) return parts.join('\n\n');
        parts.push(block);
        used += block.length;
      }
    } catch {
      /* file vanished: skip */
    }
  }
  return parts.join('\n\n');
}
