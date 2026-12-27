import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { type LlmClient, type ModelRouter, isEmbeddingClient, isLlmError } from '@localpilot/llm';
import {
  type ChatRecord,
  type ChatSummary,
  type ClientMessage,
  DEFAULT_SETTINGS,
  type InsightEntry,
  type ServerMessage,
  Settings,
} from '@localpilot/protocol';
import { resolveToolConfig } from '../config.js';
import { VectorIndex } from '../retrieval/vector-index.js';
import { createSemanticSearchTool } from '../tools/semantic-search.js';
import type { Tool } from '../tools/types.js';
import { type PipelineEvent, runPipeline } from '../agent/pipeline.js';
import { runInlineEdit } from '../edit/inline-edit.js';
import { Explainer } from '../insight/explainer.js';
import { type LoadedProjectConfig, loadProjectConfig } from '../project-config.js';
import {
  type ChatStore,
  FileChatStore,
  MAX_REPLAY_RECORDS,
  MemoryChatStore,
} from '../session/chat-store.js';
import {
  FileSessionLog,
  MemorySessionLog,
  type SessionLog,
  ensureLocalpilotDir,
  newSessionId,
  pruneOldLogs,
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
  /** Write `.localpilot/sessions/*.jsonl` and saved chats. Default true. */
  persistLogs?: boolean;
  /** Replaceable for tests. */
  chatStore?: ChatStore;
}

/** Log entries sent to the UI are cut to this many characters of JSON. */
const MAX_LOG_WIRE_CHARS = 60_000;

/** Forwards every log entry (except the event stream the UI already gets) to the debug panel. */
class TeeLog implements SessionLog {
  constructor(
    private readonly inner: SessionLog,
    private readonly forward: (kind: string, data: unknown) => void,
  ) {}
  get id(): string {
    return this.inner.id;
  }
  append(kind: string, data: unknown): void {
    this.inner.append(kind, data);
    if (kind !== 'event') this.forward(kind, data);
  }
  flush(): Promise<void> {
    return this.inner.flush();
  }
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
  private readonly chatStore: ChatStore;
  private project: LoadedProjectConfig = {
    warnings: [],
    settings: {},
    tools: {},
    ignore: [],
    autoRun: [],
  };
  private chatId: string | null = null;
  private records: ChatRecord[] = [];
  private chatList: ChatSummary[] = [];
  private lastProjectNotice = '';

  constructor(private readonly opts: SessionOptions) {
    this.settings = Settings.parse({ ...DEFAULT_SETTINGS, ...opts.initialSettings });
    this.makeClient = opts.createClient ?? createClient;
    this.chatStore =
      opts.chatStore ??
      (opts.persistLogs === false
        ? new MemoryChatStore()
        : new FileChatStore(path.join(opts.workspace.root, '.localpilot', 'chats')));
  }

  /**
   * Reads `.localpilot.json` and the latest saved chat. Call once before serving. Settings
   * precedence: defaults < project file < explicit options (CLI flags) < changes made in the UI.
   */
  async init(): Promise<void> {
    this.project = await loadProjectConfig(this.opts.workspace.root);
    // `verify` is applied live at task time instead, so editing the file takes effect at once.
    const { verifyCommands: _live, ...seed } = this.project.settings;
    void _live;
    this.settings = Settings.parse({ ...DEFAULT_SETTINGS, ...seed, ...this.opts.initialSettings });
    try {
      this.chatId = await this.chatStore.latest();
      this.records = this.chatId ? await this.chatStore.load(this.chatId) : [];
      this.chatList = await this.chatStore.list();
    } catch {
      this.chatId = null;
      this.records = [];
    }
  }

  /** Patterns from `.localpilot.json` for the explorer and file watcher. */
  get ignorePatterns(): readonly string[] {
    return this.project.ignore;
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
      ...this.projectNotices(),
      { type: 'chats', current: this.chatId, chats: this.chatList },
      { type: 'chat_history', chatId: this.chatId, records: this.records },
    ];
  }

  private projectNotices(): ServerMessage[] {
    const out: ServerMessage[] = this.project.warnings.map((message) => ({
      type: 'notice' as const,
      level: 'warning' as const,
      message,
    }));
    if (this.project.autoRun.length > 0) {
      const unique = [...new Set(this.project.autoRun)];
      out.push({
        type: 'notice',
        level: 'info',
        message: `.localpilot.json lets these commands run without asking: ${unique.join(', ')}`,
      });
    }
    return out;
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
      case 'inline_edit':
        await this.inlineEdit(msg);
        return;
      case 'chat_list':
        await this.refreshChats(msg.requestId);
        return;
      case 'chat_open':
      case 'chat_new':
      case 'chat_delete':
        await this.chatAction(msg);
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
    this.inlineAbort?.abort();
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

  private inlineAbort: AbortController | undefined;
  private index: VectorIndex | undefined;
  private readonly indexAbort = new AbortController();
  private indexWarned = '';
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
    ) => {
      const finished = {
        taskId,
        status,
        message,
        changedFiles: extra.changedFiles ?? [],
        verified: extra.verified ?? null,
        steps: extra.steps ?? 0,
        ...(extra.reason ? { reason: extra.reason } : {}),
      };
      this.record({ kind: 'finished', at: new Date().toISOString(), ...finished });
      this.send({ type: 'task_finished', ...finished });
    };

    await this.ensureChat();
    this.record({ kind: 'user', at: new Date().toISOString(), taskId, text: task });
    // The project file may have been edited since the last task.
    this.project = await loadProjectConfig(this.opts.workspace.root);
    this.announceProjectChanges();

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

    let base: SessionLog;
    if (this.opts.persistLogs === false) base = new MemorySessionLog();
    else {
      const dir = await ensureLocalpilotDir(this.opts.workspace.root);
      void pruneOldLogs(dir);
      base = new FileSessionLog(dir, newSessionId());
    }
    const log = new TeeLog(base, (kind, data) => this.sendLog(taskId, kind, data));

    const emit = (e: PipelineEvent) => {
      const wire = toWireEvent(e);
      if (wire) {
        this.send({ type: 'event', taskId, event: wire });
        // Streamed tokens are only useful live; everything else rebuilds the transcript later.
        if (wire.type !== 'token')
          this.record({ kind: 'event', at: new Date().toISOString(), taskId, event: wire });
      }
      backend.explainer.push(e);
      if (e.type === 'diff_proposed') this.sendChanges();
    };
    this.currentEmit = emit;

    try {
      const s = this.settings;
      const verify =
        s.verifyCommands.length > 0
          ? s.verifyCommands
          : (this.project.settings.verifyCommands ?? []);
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
        ...(verify.length > 0 ? { verifyCommands: verify } : {}),
        config: this.project.tools,
        extraTools: await this.semanticTools(backend.client),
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
      await this.refreshChats();
    }
  }

  // --- semantic search -----------------------------------------------------------------------

  /**
   * The `semantic_search` tool, when an embedding model is configured. The index is built in the
   * background (first run can take minutes) and the tool works on whatever is ready.
   */
  private async semanticTools(client: LlmClient): Promise<Tool[]> {
    const model = this.settings.embeddingModel?.trim();
    if (!model || !isEmbeddingClient(client)) {
      this.index = undefined;
      return [];
    }
    if (!this.index || this.index.model !== model) {
      this.index = new VectorIndex({
        workspace: this.opts.workspace,
        config: resolveToolConfig(this.project.tools),
        client,
        model,
        dir: path.join(this.opts.workspace.root, '.localpilot', 'index'),
      });
    }
    const index = this.index;
    if (index.lastError) {
      this.warnOnce(`Semantic search is off: ${index.lastError}`);
      return [];
    }
    if (!index.building) {
      let announced = false;
      void index
        .sync(this.indexAbort.signal, (p) => {
          if (!announced && p.total > 0) {
            announced = true;
            this.notice(
              'info',
              `Indexing ${p.total} file(s) for semantic search in the background…`,
            );
          }
        })
        .then(() => {
          if (announced) this.notice('info', 'Semantic search index is ready.');
        })
        .catch((err: unknown) => {
          if (this.indexAbort.signal.aborted) return;
          const why = isLlmError(err)
            ? err.message
            : err instanceof Error
              ? err.message
              : String(err);
          this.warnOnce(
            `Semantic search is off: ${why} (is "${model}" pulled? try: ollama pull ${model})`,
          );
        });
    }
    return [createSemanticSearchTool(index)];
  }

  private warnOnce(message: string): void {
    if (message === this.indexWarned) return;
    this.indexWarned = message;
    this.notice('warning', message);
  }

  // --- inline edit (Ctrl/Cmd+K) -------------------------------------------------------------------

  private async inlineEdit(msg: Extract<ClientMessage, { type: 'inline_edit' }>): Promise<void> {
    const fail = (code: string, message: string) =>
      this.send({ type: 'error', requestId: msg.requestId, code, message });
    if (this.task || this.inlineAbort) {
      return fail('busy', 'The agent is busy. Wait for it to finish or press Stop.');
    }
    const controller = new AbortController();
    this.inlineAbort = controller;
    const timer = setTimeout(() => controller.abort(), 120_000);
    let lease: Awaited<ReturnType<ModelRouter['acquire']>> | undefined;
    try {
      const backend = await this.ensureBackend();
      lease = await backend.router.acquire('coder', controller.signal);
      const replacement = await runInlineEdit({
        client: backend.client,
        model: lease.model,
        numCtx: lease.numCtx,
        signal: controller.signal,
        input: {
          path: msg.path,
          instruction: msg.instruction,
          selection: msg.selection,
          before: msg.before,
          after: msg.after,
        },
      });
      this.send({ type: 'inline_edit_result', requestId: msg.requestId, replacement });
    } catch (err) {
      if (controller.signal.aborted) fail('cancelled', 'The edit was cancelled or took too long.');
      else
        fail(
          'inline_edit_failed',
          err instanceof Error ? err.message : `Inline edit failed: ${String(err)}`,
        );
    } finally {
      clearTimeout(timer);
      lease?.release();
      this.inlineAbort = undefined;
    }
  }

  // --- chats and logs ----------------------------------------------------------------------------

  private async ensureChat(): Promise<void> {
    if (this.chatId) return;
    try {
      this.chatId = await this.chatStore.create();
      this.records = [];
    } catch (err) {
      this.notice('warning', `Chat history is unavailable: ${(err as Error).message}`);
    }
  }

  private record(rec: ChatRecord): void {
    this.records.push(rec);
    if (this.records.length > MAX_REPLAY_RECORDS)
      this.records.splice(0, this.records.length - MAX_REPLAY_RECORDS);
    if (!this.chatId) return;
    try {
      this.chatStore.append(this.chatId, rec);
    } catch {
      /* history is best effort; never fail the task over it */
    }
  }

  private async refreshChats(requestId?: string): Promise<void> {
    try {
      this.chatList = await this.chatStore.list();
    } catch {
      /* keep the previous list */
    }
    this.send({
      type: 'chats',
      ...(requestId ? { requestId } : {}),
      current: this.chatId,
      chats: this.chatList,
    });
  }

  private async chatAction(
    msg: Extract<ClientMessage, { type: 'chat_open' | 'chat_new' | 'chat_delete' }>,
  ): Promise<void> {
    if (this.task) {
      this.send({
        type: 'error',
        requestId: msg.requestId,
        code: 'busy',
        message: 'Finish or stop the running task before switching chats.',
      });
      return;
    }
    try {
      if (msg.type === 'chat_new') {
        this.chatId = null;
        this.records = [];
      } else if (msg.type === 'chat_open') {
        this.records = await this.chatStore.load(msg.chatId);
        this.chatId = msg.chatId;
      } else {
        await this.chatStore.remove(msg.chatId);
        if (msg.chatId === this.chatId) {
          this.chatId = null;
          this.records = [];
        }
      }
    } catch (err) {
      this.send({
        type: 'error',
        requestId: msg.requestId,
        code: 'chat_failed',
        message: err instanceof Error ? err.message : String(err),
      });
    }
    this.send({
      type: 'chat_history',
      requestId: msg.requestId,
      chatId: this.chatId,
      records: this.records,
    });
    await this.refreshChats(msg.requestId);
  }

  private sendLog(taskId: string, kind: string, data: unknown): void {
    let json: string;
    try {
      json = JSON.stringify(data) ?? 'null';
    } catch {
      json = JSON.stringify(String(data));
    }
    const cut = json.length > MAX_LOG_WIRE_CHARS;
    const shown = cut
      ? {
          preview: `${json.slice(0, MAX_LOG_WIRE_CHARS / 2)}\n… [${json.length - MAX_LOG_WIRE_CHARS} characters cut] …\n${json.slice(-MAX_LOG_WIRE_CHARS / 2)}`,
        }
      : data;
    this.send({
      type: 'log_entry',
      entry: {
        at: new Date().toISOString(),
        kind,
        taskId,
        data: shown,
        ...(cut ? { truncated: true } : {}),
      },
    });
  }

  /** Tells the UI about problems in `.localpilot.json`, once per distinct content. */
  private announceProjectChanges(): void {
    const key = JSON.stringify([this.project.warnings, this.project.autoRun]);
    if (key === this.lastProjectNotice) return;
    this.lastProjectNotice = key;
    if (key === '[[],[]]') return;
    for (const m of this.projectNotices()) this.send(m);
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
    this.indexAbort.abort();
    this.backend?.explainer.stop();
  }
}
