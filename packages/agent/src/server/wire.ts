import type { RouterEvent } from '@localpilot/llm';
import type { ApprovalRequestWire, PendingChangeWire, WireEvent } from '@localpilot/protocol';
import type { PipelineEvent } from '../agent/pipeline.js';
import type { ApprovalRequest } from '../tools/executor.js';
import type { ChangeSet } from '../workspace/change-set.js';

const MAX_FULL_TEXT = 512 * 1024;

/** One-line description of what the user is being asked to approve. */
export function summarizeApproval(req: ApprovalRequest): string {
  return req.kind === 'command' ? `run \`${req.command}\`` : `${req.tool} ${req.relPath}`;
}

export function toWireApproval(req: ApprovalRequest): ApprovalRequestWire {
  if (req.kind === 'command') {
    return {
      kind: 'command',
      tool: req.tool,
      command: req.command,
      risk: req.classification.risk,
      reasons: [...req.classification.reasons],
      reason: req.reason,
    };
  }
  return {
    kind: 'write',
    tool: req.tool,
    path: req.relPath,
    isNewFile: req.isNewFile,
    diff: req.diff,
    reason: req.reason,
  };
}

function routerEvent(e: RouterEvent): WireEvent {
  switch (e.type) {
    case 'model_swap':
      return {
        type: 'model_swap',
        phase: e.phase,
        role: e.role,
        model: e.model,
        unloaded: e.unloaded,
        ...(e.ms === undefined ? {} : { ms: e.ms }),
      };
    case 'model_fallback':
      return {
        type: 'model_fallback',
        role: e.role,
        wanted: e.wanted,
        using: e.using,
        reason: e.reason,
      };
    case 'model_shared':
      return { type: 'model_shared', role: e.role, model: e.model, reason: e.reason };
  }
}

/** Converts internal pipeline events into plain JSON for the UI. Returns undefined for events the UI does not need. */
export function toWireEvent(e: PipelineEvent): WireEvent | undefined {
  switch (e.type) {
    case 'state':
      return { type: 'state', state: e.state, step: e.step };
    case 'model_delta': {
      const d = e.delta;
      if (d.type === 'content')
        return { type: 'token', step: e.step, kind: 'content', text: d.text };
      if (d.type === 'thinking')
        return { type: 'token', step: e.step, kind: 'thinking', text: d.text };
      return undefined;
    }
    case 'repair': {
      const r = e.repair;
      const detail =
        r.kind === 'deterministic'
          ? `fixed locally: ${r.steps.join(', ').replace(/_/g, ' ')}`
          : r.error;
      return { type: 'repair', step: e.step, kind: r.kind, detail };
    }
    case 'thought':
      return { type: 'thought', step: e.step, text: e.text };
    case 'tool_call':
      return { type: 'tool_call', step: e.step, tool: e.tool, args: e.args };
    case 'approval':
      return {
        type: 'approval_result',
        step: e.step,
        approved: e.approved,
        summary: summarizeApproval(e.request),
      };
    case 'tool_result':
      return {
        type: 'tool_result',
        step: e.step,
        tool: e.execution.tool,
        ok: e.execution.result.ok,
        output: e.execution.result.output,
        approval: e.execution.approval,
        ...(e.execution.result.data ? { data: { ...e.execution.result.data } } : {}),
      };
    case 'compaction':
      return {
        type: 'compaction',
        step: e.step,
        compacted: e.compacted,
        tokensBefore: e.tokensBefore,
        tokensAfter: e.tokensAfter,
      };
    case 'verify':
      return { type: 'verify', step: e.step, command: e.command, ok: e.ok, output: e.output };
    case 'diff_proposed':
      return {
        type: 'diff_proposed',
        step: e.step,
        path: e.relPath,
        diff: e.diff,
        isNewFile: e.isNewFile,
        awaitingReview: e.awaitingReview,
        lineRanges: e.lineRanges.map((r) => ({ start: r.start, end: r.end })),
      };
    case 'context':
      return { type: 'context', step: e.step, usedTokens: e.usedTokens, numCtx: e.numCtx };
    case 'warning':
      return { type: 'warning', step: e.step, message: e.message };
    case 'done':
      return { type: 'done', step: e.step, final: e.final, verified: e.verified };
    case 'abort':
      return { type: 'abort', step: e.step, reason: e.reason, message: e.message };
    case 'phase':
      return {
        type: 'phase',
        role: e.role,
        model: e.model,
        shared: e.shared,
        ...(e.fallbackFrom ? { fallbackFrom: e.fallbackFrom } : {}),
      };
    case 'router':
      return routerEvent(e.event);
    case 'handoff':
      return { type: 'handoff', packet: e.packet, tokens: e.tokens };
  }
}

/** The review list as the UI needs it, including both sides of each diff for the Monaco diff editor. */
export function pendingChanges(changes: ChangeSet): PendingChangeWire[] {
  return changes.pending().map((p) => {
    const small = p.current.length <= MAX_FULL_TEXT && (p.original?.length ?? 0) <= MAX_FULL_TEXT;
    return {
      path: p.relPath,
      diff: changes.pendingDiff(p.relPath) ?? '',
      isNewFile: p.original === null,
      ...(small ? { original: p.original, current: p.current } : {}),
    };
  });
}
