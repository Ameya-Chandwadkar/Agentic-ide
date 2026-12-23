import { randomUUID } from 'node:crypto';
import { type LlmClient, type ModelRouter, isLlmError } from '@localpilot/llm';
import {
  type ClientMessage,
  DEFAULT_SETTINGS,
  type InsightEntry,
  type ServerMessage,
  Settings,
} from '@localpilot/protocol';
import { type PipelineEvent, runPipeline } from '../agent/pipeline.js';
import { Explainer } from '../insight/explainer.js';
import {
  FileSessionLog,
  MemorySessionLog,
  type SessionLog,
  ensureLocalpilotDir,
  newSessionId,
} from '../session/session-log.js';
import type { ApprovalRequest } from '../tools/executor.js';
import { ChangeSet, FileConflictError } from '../workspace/change-set.js';
import type { Workspace } from '../workspace/workspace.js';
import { createClient, createRouter, isModelControl, resolveRoles, budgetBytes } from './models.js';
import { pendingChanges, toWireApproval, toWireEvent } from './wire.js';

export interface SessionOptions {
  workspace: Workspace;
  /** Delivers a message to every connected UI. */
  send: (msg: ServerMessage) => void;
  initialSettings?: Partial<Settings>;
  /** Replaceable for tests. */
  createClient?: (s: Settings) => LlmClient;
  /** Write `.localpilot/sessions/*.jsonl`. Default true. */
  persistLogs?: boolean;
}

interface Backend {
  key: string;
  client: LlmClient;
  router: ModelRouter;
  explainer: Explainer;
  model: string;
}

interface RunningTask {
  taskId: string;
  controller: AbortController;
  done: Promise<void>;
}

const RESTART_KEYS = [
  'backend',
  'endpoint',
  'model',
  'roles',
  'numCtx',
  'budgetGb',
  'insightVerbose',
] as const;

/**
 * One agent session shared by all connected UIs: settings, the review list (ChangeSet), the
 * running task, pending approvals and the model router. Transport-agnostic: everything it says goes
 * through `send`, everything it is told arrives as a {@link ClientMessage}.
 */
export class AgentSession {
  private settings: Settings;
  readonly changes = new ChangeSet();
  private backend: Backend | undefined;
  private task: RunningTask | undefined;
  private readonly approvals = new Map<string, (approved: boolean) => void>();
  private readonly makeClient: (s: Settings) => LlmClient;

  constructor(private readonly opts: SessionOptions) {
    this.settings = Settings.parse({ ...DEFAULT_SETTINGS, ...opts.initialSettings });
    this.makeClient = opts.createClient ?? createClient;
  }

  get currentSettings(): Settings {
    return this.settings;
  }
  get currentTaskId(): string | null {
    return this.task?.taskId ?? null;
  }
  get workspace(): Workspace {
    return this.opts.workspace;
  }

  private send(msg: ServerMessage): void {
    try {
      this.opts.send(msg);
    } catch {
      /* a broken connection must not break the session */
    }
  }

  notice(level: 'info' | 'warning' | 'error', message: string): void {
    this.send({ type: 'notice', level, message });
  }

  /** Current review list, sent after anything that can change it. */
  sendChanges(): void {
    this.send({
      type: 'changes',
      pending: pendingChanges(this.changes),
      canUndo: this.changes.snapshots().length > 0,
    });
  }

  /** Initial state for a freshly connected UI. */
  snapshot(): ServerMessage[] {
    return [
      { type: 'settings', settings: this.settings },
      {
        type: 'changes',
        pending: pendingChanges(this.changes),
        canUndo: this.changes.snapshots().length > 0,
      },
    ];
  }

  // ---------------------------------------------------------------------------------------------

  async handle(msg: ClientMessage): Promise<void> {
    switch (msg.type) {
      case 'run_task':
        this.startTask(msg.taskId, msg.task, msg.settings);
        return;
      case 'stop':
        this.stop();
        return;
      case 'approval_response':
        this.resolveApproval(msg.approvalId, msg.approved);
        return;
      case 'set_settings':
        this.updateSettings(msg.settings);
        return;
      case 'get_state':
        for (const m of this.snapshot()) this.send(m);
        return;
      case 'changes_action':
        await this.changesAction(msg.action, msg.path);
        return;
      case 'explain':
        await this.explain(msg);
        return;
      case 'list_models':
        await this.listModels(msg.requestId);
        return;
      default:
        // fs_* and ping are handled by the transport layer.
        return;
    }
  }

  // --- settings --------------------------------------------------------------------------------

  updateSettings(patch: Partial<Settings>): void {
    const next = Settings.safeParse({ ...this.settings, ...patch });
    if (!next.success) {
      this.send({
        type: 'error',
        code: 'bad_settings',
        message: next.error.issues.map((i) => i.message).join('; '),
      });
      return;
    }
    const before = this.settings;
    this.settings = next.data;
    const restart = RESTART_KEYS.some(
      (k) => JSON.stringify(before[k]) !== JSON.stringify(next.data[k]),
    );
    if (restart && !this.task) this.backend = undefined;
    else if (restart) this.notice('info', 'Model settings change applies from the next task.');
    this.backend?.explainer.setEnabled(next.data.insight);
    this.send({ type: 'settings', settings: this.settings });
  }

  // --- tasks -----------------------------------------------------------------------------------

  private startTask(taskId: string, task: string, overrides: Partial<Settings> | undefined): void {
    if (this.task) {
      this.send({
        type: 'error',
        code: 'busy',
        message: 'A task is already running. Stop it first.',
      });
      return;
    }
    if (overrides) this.updateSettings(overrides);
    const controller = new AbortController();
    const done = this.runTask(taskId, task, controller.signal).finally(() => {
      this.task = undefined;
    });
    this.task = { taskId, controller, done };
  }

  /** Resolves when the running task (if any) has finished. */
  async idle(): Promise<void> {
    await this.task?.done;
  }

  stop(): void {
    this.task?.controller.abort();
    for (const resolve of this.approvals.values()) resolve(false);
    this.approvals.clear();
  }

  private async ensureBackend(): Promise<Backend> {
    const s = this.settings;
    const key = JSON.stringify([
      s.backend,
      s.endpoint,
      s.model,
      s.roles,
      s.numCtx,
      s.budgetGb,
      s.insightVerbose,
    ]);
    if (this.backend?.key === key) return this.backend;
    const client = this.makeClient(s);
    const installed = await client.listModels();
    const { model, roles } = resolveRoles(s, installed);
    const router = createRouter(client, s, roles, (event) =>
      this.currentEmit?.({ type: 'router', event }),
    );
    const explainer = new Explainer({
      client,
      acquire: (signal) => router.acquire('explainer', signal),
      onInsight: (entry: InsightEntry) => this.send({ type: 'insight', entry }),
      onNotice: (m) => this.notice('warning', m),
      verbose: s.insightVerbose,
    });
    explainer.setEnabled(s.insight);
    this.backend = { key, client, router, explainer, model };
    return this.backend;
  }

  private currentEmit: ((e: PipelineEvent) => void) | undefined;

  private async runTask(taskId: string, task: string, signal: AbortSignal): Promise<void> {
    const finish = (
      status: 'done' | 'aborted',
      message: string,
      extra: {
        reason?: string;
        changedFiles?: string[];
        verified?: boolean | null;
        steps?: number;
      } = {},
    ) =>
      this.send({
        type: 'task_finished',
        taskId,
        status,
        message,
        changedFiles: extra.changedFiles ?? [],
        verified: extra.verified ?? null,
        steps: extra.steps ?? 0,
        ...(extra.reason ? { reason: extra.reason } : {}),
      });

    // Re-read the installed models for every task (the user may have pulled or removed one).
    this.backend?.explainer.stop();
    this.backend = undefined;
    let backend: Backend;
    try {
      backend = await this.ensureBackend();
    } catch (err) {
      const message = isLlmError(err)
        ? err.message
        : `Cannot start the model backend: ${err instanceof Error ? err.message : String(err)}`;
      this.send({ type: 'error', code: 'model_backend', message });
      finish('aborted', message, { reason: 'model_error' });
      return;
    }

    const log: SessionLog =
      this.opts.persistLogs === false
        ? new MemorySessionLog()
        : new FileSessionLog(await ensureLocalpilotDir(this.opts.workspace.root), newSessionId());

    const emit = (e: PipelineEvent) => {
      const wire = toWireEvent(e);
      if (wire) this.send({ type: 'event', taskId, event: wire });
      backend.explainer.push(e);
      if (e.type === 'diff_proposed') this.sendChanges();
    };
    this.currentEmit = emit;

    try {
      const s = this.settings;
      const result = await runPipeline({
        client: backend.client,
        router: backend.router,
        workspace: this.opts.workspace,
        task,
        mode: () => this.settings.mode,
        approve: (req, sig) => this.askApproval(taskId, req, sig),
        maxSteps: s.maxSteps,
        changes: this.changes,
        usePlanner: s.usePlanner,
        useReviewer: s.useReviewer,
        ...(s.verifyCommands.length > 0 ? { verifyCommands: s.verifyCommands } : {}),
        signal,
        log,
        onEvent: emit,
      });
      finish(result.status, result.message, {
        ...(result.reason ? { reason: result.reason } : {}),
        changedFiles: result.changedFiles,
        verified: result.verified,
        steps: result.steps,
      });
    } catch (err) {
      const message = `The agent crashed: ${err instanceof Error ? err.message : String(err)}`;
      this.send({ type: 'error', code: 'agent_crash', message });
      finish('aborted', message, { reason: 'model_error' });
    } finally {
      this.currentEmit = undefined;
      await log.flush();
      this.sendChanges();
    }
  }

  // --- approvals -------------------------------------------------------------------------------

  private askApproval(
    taskId: string,
    request: ApprovalRequest,
    signal?: AbortSignal,
  ): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const approvalId = randomUUID();
      const settle = (approved: boolean) => {
        if (!this.approvals.delete(approvalId)) return;
        this.send({ type: 'approval_resolved', approvalId, approved });
        resolve(approved);
      };
      this.approvals.set(approvalId, settle);
      signal?.addEventListener('abort', () => settle(false), { once: true });
      if (signal?.aborted) return settle(false);
      this.send({ type: 'approval_request', approvalId, taskId, request: toWireApproval(request) });
    });
  }

  private resolveApproval(approvalId: string, approved: boolean): void {
    const settle = this.approvals.get(approvalId);
    if (!settle) {
      this.send({
        type: 'error',
        code: 'unknown_approval',
        message: 'That approval request is no longer pending.',
      });
      return;
    }
    settle(approved);
  }

  // --- review list -----------------------------------------------------------------------------

  private async changesAction(
    action: 'accept' | 'reject' | 'accept_all' | 'reject_all' | 'undo',
    relPath?: string,
  ): Promise<void> {
    const touched: string[] = [];
    try {
      switch (action) {
        case 'accept':
          if (!relPath || !this.changes.accept(relPath))
            this.notice('warning', 'Nothing to accept for that file.');
          break;
        case 'accept_all':
          this.changes.acceptAll();
          break;
        case 'reject':
          if (!relPath) throw new Error('reject needs a path');
          touched.push((await this.changes.reject(relPath)).relPath);
          break;
        case 'reject_all':
          touched.push(...(await this.changes.rejectAll()).map((e) => e.relPath));
          break;
        case 'undo': {
          const entry = await this.changes.undo();
          if (entry) touched.push(entry.relPath);
          else this.notice('info', 'Nothing to undo.');
          break;
        }
      }
    } catch (err) {
      const conflict = err instanceof FileConflictError;
      this.send({
        type: 'error',
        code: conflict ? 'conflict' : 'changes_failed',
        message: err instanceof Error ? err.message : String(err),
      });
    }
    this.sendChanges();
    if (touched.length > 0) this.send({ type: 'fs_changed', paths: touched });
  }

  // --- insight / models ------------------------------------------------------------------------

  private async explain(msg: Extract<ClientMessage, { type: 'explain' }>): Promise<void> {
    try {
      const backend = await this.ensureBackend();
      const entry = await backend.explainer.explainOnDemand({
        ...(msg.path ? { path: msg.path } : {}),
        ...(msg.diff ? { diff: msg.diff } : {}),
        ...(msg.note ? { note: msg.note } : {}),
        ...(msg.line ? { line: msg.line } : {}),
      });
      this.send({ type: 'insight', entry, requestId: msg.requestId });
    } catch (err) {
      this.send({
        type: 'error',
        requestId: msg.requestId,
        code: 'explain_failed',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async listModels(requestId: string): Promise<void> {
    const s = this.settings;
    const client = this.backend?.client ?? this.makeClient(s);
    const reply = { type: 'models' as const, requestId, budgetBytes: budgetBytes(s) };
    try {
      const installed = await client.listModels();
      const running = isModelControl(client) ? await client.ps().catch(() => []) : [];
      let selected: string | undefined;
      try {
        selected = resolveRoles(s, installed).model;
      } catch {
        selected = undefined;
      }
      this.send({
        ...reply,
        installed: installed.map((m) => ({
          name: m.name,
          ...(m.sizeBytes === undefined ? {} : { sizeBytes: m.sizeBytes }),
        })),
        running: running.map((r) => ({
          name: r.name,
          sizeBytes: r.sizeBytes,
          sizeVramBytes: r.sizeVramBytes ?? 0,
        })),
        ...(selected ? { selected } : {}),
      });
    } catch (err) {
      this.send({
        ...reply,
        installed: [],
        running: [],
        error: isLlmError(err)
          ? err.message
          : `Cannot reach the model server: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  /** Stops everything; called when the server shuts down. */
  dispose(): void {
    this.stop();
    this.backend?.explainer.stop();
  }
}
