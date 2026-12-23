import { HANDOFF_MAX_TOKENS, HandoffPacket } from '@localpilot/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { estimateTokens } from '../context/context.js';
import { type TempWorkspace, createTempWorkspace } from '../testing/temp-workspace.js';
import {
  HandoffTracker,
  buildHandoff,
  mergeRanges,
  parsePlan,
  readExcerpts,
  renderHandoff,
} from './handoff.js';
import type { AgentEvent } from './loop.js';

let t: TempWorkspace;
afterEach(async () => t?.cleanup());

describe('parsePlan', () => {
  it('reads numbered and bulleted steps, capped', () => {
    const steps = parsePlan('Plan:\n1. Edit src/a.ts\n2) Add test\n- Run checks\nnot a step');
    expect(steps.map((s) => s.text)).toEqual(['Edit src/a.ts', 'Add test', 'Run checks']);
    expect(steps.every((s) => s.status === 'pending')).toBe(true);
    expect(parsePlan(Array.from({ length: 20 }, (_, i) => `${i + 1}. s`).join('\n'))).toHaveLength(
      8,
    );
  });
  it('falls back to one step for free text and none for empty', () => {
    expect(parsePlan('just do the thing')).toEqual([
      { id: 1, text: 'just do the thing', status: 'pending' },
    ]);
    expect(parsePlan('')).toEqual([]);
  });
});

describe('mergeRanges', () => {
  it('merges overlapping and adjacent ranges', () => {
    expect(
      mergeRanges([
        { start: 10, end: 12 },
        { start: 1, end: 3 },
        { start: 4, end: 5 },
        { start: 11, end: 20 },
      ]),
    ).toEqual([
      { start: 1, end: 5 },
      { start: 10, end: 20 },
    ]);
  });
});

describe('HandoffTracker + buildHandoff', () => {
  const events: AgentEvent[] = [
    { type: 'tool_call', step: 1, tool: 'read_file', args: { path: 'src/a.ts' } },
    { type: 'tool_call', step: 2, tool: 'read_file', args: { path: 'src/b.ts' } },
    {
      type: 'diff_proposed',
      step: 3,
      relPath: 'src/b.ts',
      diff: '--- a/src/b.ts\n+++ b/src/b.ts\n@@ -1 +1,2 @@\n-old\n+new\n+newer\n',
      isNewFile: false,
      awaitingReview: true,
      lineRanges: [{ start: 1, end: 2 }],
    },
    {
      type: 'verify',
      step: 3,
      command: 'npm test',
      ok: false,
      output: 'a\nb\nAssertionError: boom',
    },
  ];

  it('builds a schema-valid packet from events, deterministically', async () => {
    t = await createTempWorkspace({
      'src/a.ts': 'export function a() {}\n',
      'src/b.ts': 'export function bee() {}\nexport class B {}\n',
    });
    const tracker = new HandoffTracker();
    events.forEach((e) => tracker.observe(e));
    const packet = await buildHandoff({
      from: 'coder',
      to: 'reviewer',
      task: 'do it',
      plan: parsePlan('1. change b'),
      tracker,
      workspace: t.ws,
      now: () => new Date('2026-01-01T00:00:00Z'),
    });
    expect(HandoffPacket.safeParse(packet).success).toBe(true);
    expect(packet.files_touched).toEqual([
      { path: 'src/b.ts', change_summary: '+2 -1 lines', line_ranges: [{ start: 1, end: 2 }] },
    ]);
    expect(packet.files_read).toEqual(['src/a.ts']);
    expect(packet.key_symbols).toEqual([
      'src/b.ts: export function bee()',
      'src/b.ts: export class B',
    ]);
    expect(packet.last_verify_result).toMatchObject({ ok: false, command: 'npm test' });
    expect(packet.open_errors[0]).toContain('AssertionError: boom');
    expect(packet.next_instruction).toMatch(/APPROVE/);
  });

  it('renders text containing the packet content', async () => {
    t = await createTempWorkspace({ 'src/b.ts': 'export function bee() {}\n' });
    const tracker = new HandoffTracker();
    events.forEach((e) => tracker.observe(e));
    const packet = await buildHandoff({
      from: 'planner',
      to: 'coder',
      task: 'do it',
      plan: parsePlan('1. change b'),
      tracker,
      workspace: t.ws,
    });
    const { text, tokens } = renderHandoff(packet);
    expect(text).toContain('# Handoff: planner -> coder');
    expect(text).toContain('1. [pending] change b');
    expect(text).toContain('src/b.ts (+2 -1 lines; lines 1-2)');
    expect(text).toContain('Last check (npm test): FAILED');
    expect(tokens).toBeLessThanOrEqual(HANDOFF_MAX_TOKENS);
  });
});

describe('renderHandoff budget', () => {
  it('never exceeds 1500 tokens, however large the packet', () => {
    const big = (n: number, s: string) =>
      Array.from({ length: n }, (_, i) => `${s} ${i} ${'x'.repeat(200)}`);
    const packet: HandoffPacket = {
      version: 1,
      from_role: 'coder',
      to_role: 'reviewer',
      task: 'T'.repeat(5000),
      goal: 'goal',
      plan: Array.from({ length: 8 }, (_, i) => ({
        id: i + 1,
        text: 'p'.repeat(300).slice(0, 200),
        status: 'done' as const,
      })),
      files_touched: Array.from({ length: 40 }, (_, i) => ({
        path: `src/file${i}.ts`,
        change_summary: 'summary '.repeat(20),
        line_ranges: Array.from({ length: 10 }, (_, j) => ({ start: j * 10 + 1, end: j * 10 + 5 })),
      })),
      files_read: big(80, 'src/read'),
      key_symbols: big(50, 'sym'),
      decisions_and_constraints: big(30, 'decision'),
      open_errors: big(20, 'error'),
      last_verify_result: { ok: false, command: 'npm test', summary: 'e'.repeat(2000) },
      next_instruction: 'Review everything. '.repeat(100),
      created_at: '2026-01-01T00:00:00Z',
    };
    const r = renderHandoff(packet);
    expect(estimateTokens(r.text)).toBeLessThanOrEqual(HANDOFF_MAX_TOKENS);
    expect(r.text).toContain('Your instruction (reviewer)');
    expect(HandoffPacket.safeParse(r.packet).success).toBe(true);
  });

  it('keeps a small packet untouched', () => {
    const p: HandoffPacket = {
      version: 1,
      from_role: null,
      to_role: 'planner',
      task: 'x',
      goal: 'x',
      plan: [],
      files_touched: [],
      files_read: [],
      key_symbols: [],
      decisions_and_constraints: [],
      open_errors: [],
      last_verify_result: null,
      next_instruction: 'go',
      created_at: 'now',
    };
    expect(renderHandoff(p).packet).toEqual(p);
  });
});

describe('readExcerpts', () => {
  it('returns numbered code around changed ranges only', async () => {
    t = await createTempWorkspace({
      'a.ts': Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n'),
    });
    const packet = {
      files_touched: [{ path: 'a.ts', change_summary: '', line_ranges: [{ start: 10, end: 11 }] }],
    } as unknown as HandoffPacket;
    const text = await readExcerpts(t.ws, packet);
    expect(text).toContain('a.ts lines 7-14:');
    expect(text).toContain('  10 | line 10');
    expect(text).not.toContain('line 20');
  });
});
