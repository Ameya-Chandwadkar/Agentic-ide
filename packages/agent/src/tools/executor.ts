import type { CommandClassification } from '../policy/command-classifier.js';
import { type PolicyDecision, type PolicyMode, decide } from '../policy/policy.js';
import {
  type ChangeSet,
  FileConflictError,
  type SnapshotEntry,
  unifiedDiff,
} from '../workspace/change-set.js';
import { type Tool, type ToolContext, type ToolResult, failure } from './types.js';

export type ApprovalRequest =
  | {
      kind: 'command';
      tool: string;
      command: string;
      classification: CommandClassification;
      reason: string;
    }
  | {
      kind: 'write';
      tool: string;
      relPath: string;
      isNewFile: boolean;
      diff: string;
      reason: string;
    };

/** Asks the user (UI or terminal). Resolve `true` to approve. */
export type Approver = (request: ApprovalRequest, signal?: AbortSignal) => Promise<boolean>;

export type ApprovalOutcome = 'not_needed' | 'approved' | 'declined' | 'denied';

export interface ToolExecution {
  tool: string;
  args: unknown;
  result: ToolResult;
  decision: PolicyDecision | undefined;
  approval: ApprovalOutcome;
  /** Set when a file change was written. */
  applied?: SnapshotEntry;
}

export interface ToolExecutorOptions {
  tools: readonly Tool[];
  context: ToolContext;
  changes: ChangeSet;
  approve: Approver;
  /** Read on every call so the UI can switch modes mid-session. */
  mode: () => PolicyMode;
}

/** Runs tool calls through policy, approval and the change set. */
export class ToolExecutor {
  private readonly byName: Map<string, Tool>;

  constructor(private readonly opts: ToolExecutorOptions) {
    this.byName = new Map(opts.tools.map((t) => [t.name, t]));
  }

  get tools(): readonly Tool[] {
    return this.opts.tools;
  }

  async execute(toolName: string, args: unknown, signal?: AbortSignal): Promise<ToolExecution> {
    const base = { tool: toolName, args };
    const tool = this.byName.get(toolName);
    if (!tool) {
      const names = [...this.byName.keys()].join(', ');
      return {
        ...base,
        result: failure(`Unknown tool "${toolName}". Available: ${names}.`),
        decision: undefined,
        approval: 'not_needed',
      };
    }

    const ctx: ToolContext = signal ? { ...this.opts.context, signal } : this.opts.context;
    const prepared = await tool.prepare(args, ctx);
    if (!prepared.ok)
      return { ...base, result: prepared.result, decision: undefined, approval: 'not_needed' };

    let approval: ApprovalOutcome = 'not_needed';
    let decision: PolicyDecision | undefined;
    const subject = prepared.subject;
    if (subject.kind === 'command') {
      decision = decide(subject, this.opts.mode());
      if (decision.outcome === 'deny') {
        return {
          ...base,
          result: failure(`Command not allowed: ${decision.reason}.`),
          decision,
          approval: 'denied',
        };
      }
      if (decision.outcome === 'ask') {
        const ok = await this.opts.approve(
          {
            kind: 'command',
            tool: toolName,
            command: subject.command,
            classification: subject.classification,
            reason: decision.reason,
          },
          signal,
        );
        if (!ok) {
          return {
            ...base,
            result: failure('The user declined to run this command.'),
            decision,
            approval: 'declined',
          };
        }
        approval = 'approved';
      }
    }

    const result = await prepared.run();
    if (!result.ok || !result.change) return { ...base, result, decision, approval };

    // Write tools only propose; apply here after policy.
    const change = result.change;
    const isNewFile = change.before === null;
    decision = decide({ kind: 'write', relPath: change.relPath, isNewFile }, this.opts.mode());
    if (decision.outcome === 'ask') {
      const ok = await this.opts.approve(
        {
          kind: 'write',
          tool: toolName,
          relPath: change.relPath,
          isNewFile,
          diff: unifiedDiff(change.relPath, change.before, change.after),
          reason: decision.reason,
        },
        signal,
      );
      if (!ok) {
        return {
          ...base,
          result: failure(`The user rejected the change to ${change.relPath}.`),
          decision,
          approval: 'declined',
        };
      }
      approval = 'approved';
    }
    try {
      const applied = await this.opts.changes.apply(change, {
        review: decision.review,
        source: toolName,
      });
      return { ...base, result, decision, approval, applied };
    } catch (err) {
      if (err instanceof FileConflictError)
        return { ...base, result: failure(err.message), decision, approval };
      throw err;
    }
  }
}
