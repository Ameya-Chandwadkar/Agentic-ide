import { z } from 'zod';
import { HandoffPacket, LineRange, ModelRoleSchema } from './handoff.js';
import { InsightEntry } from './insight.js';

export const PolicyModeSchema = z.enum(['ask-always', 'ask-destructive', 'auto']);
export type PolicyModeName = z.infer<typeof PolicyModeSchema>;

/** User-adjustable settings of a session. Everything has a default on the agent side. */
export const Settings = z.object({
  /** Model server: `ollama` (native API) or `openai` (llama.cpp server, LM Studio). */
  backend: z.enum(['ollama', 'openai']),
  endpoint: z.string().optional(),
  /** Model for every role unless `roles` overrides it. Empty = auto-select a coder model. */
  model: z.string().optional(),
  roles: z.partialRecord(ModelRoleSchema, z.string()),
  mode: PolicyModeSchema,
  numCtx: z.number().int().min(512),
  maxSteps: z.number().int().min(1).max(200),
  /** Commands that must pass before the agent may finish. Empty = auto-detect. */
  verifyCommands: z.array(z.string()),
  insight: z.boolean(),
  insightVerbose: z.boolean(),
  /** Memory budget for loaded models in GB (0 = automatic). */
  budgetGb: z.number().min(0),
  usePlanner: z.boolean(),
  useReviewer: z.boolean(),
  /** Embedding model for semantic search (e.g. `nomic-embed-text`). Empty / unset = off. */
  embeddingModel: z.string().optional(),
});
export type Settings = z.infer<typeof Settings>;

export const DEFAULT_SETTINGS: Settings = {
  backend: 'ollama',
  roles: {},
  mode: 'ask-destructive',
  numCtx: 8192,
  maxSteps: 25,
  verifyCommands: [],
  insight: false,
  insightVerbose: false,
  budgetGb: 0,
  usePlanner: true,
  useReviewer: true,
};

// ---------------------------------------------------------------------------------------------
// Agent events as they appear on the wire (plain JSON, no internal objects)
// ---------------------------------------------------------------------------------------------

export const WireEvent = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('state'),
    state: z.enum(['PLAN', 'ACT', 'OBSERVE', 'VERIFY', 'DONE', 'ABORT']),
    step: z.number(),
  }),
  z.object({
    type: z.literal('token'),
    step: z.number(),
    kind: z.enum(['content', 'thinking']),
    text: z.string(),
  }),
  z.object({ type: z.literal('thought'), step: z.number(), text: z.string() }),
  z.object({ type: z.literal('tool_call'), step: z.number(), tool: z.string(), args: z.unknown() }),
  z.object({
    type: z.literal('tool_result'),
    step: z.number(),
    tool: z.string(),
    ok: z.boolean(),
    output: z.string(),
    approval: z.enum(['not_needed', 'approved', 'declined', 'denied']),
    data: z.record(z.string(), z.unknown()).optional(),
  }),
  z.object({
    type: z.literal('diff_proposed'),
    step: z.number(),
    path: z.string(),
    diff: z.string(),
    isNewFile: z.boolean(),
    awaitingReview: z.boolean(),
    lineRanges: z.array(LineRange),
  }),
  z.object({
    type: z.literal('verify'),
    step: z.number(),
    command: z.string(),
    ok: z.boolean(),
    output: z.string(),
  }),
  z.object({
    type: z.literal('compaction'),
    step: z.number(),
    compacted: z.number(),
    tokensBefore: z.number(),
    tokensAfter: z.number(),
  }),
  z.object({
    type: z.literal('repair'),
    step: z.number(),
    kind: z.enum(['deterministic', 'reprompt', 'failed']),
    detail: z.string(),
  }),
  z.object({
    type: z.literal('context'),
    step: z.number(),
    usedTokens: z.number(),
    numCtx: z.number(),
  }),
  z.object({ type: z.literal('warning'), step: z.number(), message: z.string() }),
  z.object({
    type: z.literal('approval_result'),
    step: z.number(),
    approved: z.boolean(),
    summary: z.string(),
  }),
  z.object({
    type: z.literal('phase'),
    role: ModelRoleSchema,
    model: z.string(),
    shared: z.boolean(),
    fallbackFrom: z.string().optional(),
  }),
  z.object({
    type: z.literal('model_swap'),
    phase: z.enum(['start', 'done']),
    role: ModelRoleSchema,
    model: z.string(),
    unloaded: z.array(z.string()),
    ms: z.number().optional(),
  }),
  z.object({
    type: z.literal('model_fallback'),
    role: ModelRoleSchema,
    wanted: z.string(),
    using: z.string(),
    reason: z.string(),
  }),
  z.object({
    type: z.literal('model_shared'),
    role: ModelRoleSchema,
    model: z.string(),
    reason: z.string(),
  }),
  z.object({ type: z.literal('handoff'), packet: HandoffPacket, tokens: z.number() }),
  z.object({
    type: z.literal('done'),
    step: z.number(),
    final: z.string(),
    verified: z.boolean().nullable(),
  }),
  z.object({ type: z.literal('abort'), step: z.number(), reason: z.string(), message: z.string() }),
]);
export type WireEvent = z.infer<typeof WireEvent>;

export const ApprovalRequestWire = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('command'),
    tool: z.string(),
    command: z.string(),
    risk: z.enum(['read_only', 'mutating', 'dangerous', 'blocked']),
    reasons: z.array(z.string()),
    reason: z.string(),
  }),
  z.object({
    kind: z.literal('write'),
    tool: z.string(),
    path: z.string(),
    isNewFile: z.boolean(),
    diff: z.string(),
    reason: z.string(),
  }),
]);
export type ApprovalRequestWire = z.infer<typeof ApprovalRequestWire>;

export const PendingChangeWire = z.object({
  path: z.string(),
  diff: z.string(),
  isNewFile: z.boolean(),
  /** Full texts for the diff editor (omitted when larger than 512 KB). */
  original: z.string().nullable().optional(),
  current: z.string().optional(),
});
export type PendingChangeWire = z.infer<typeof PendingChangeWire>;

export const FsEntry = z.object({
  name: z.string(),
  path: z.string(),
  kind: z.enum(['file', 'dir']),
  size: z.number().optional(),
});
export type FsEntry = z.infer<typeof FsEntry>;

export const InstalledModelWire = z.object({ name: z.string(), sizeBytes: z.number().optional() });
export const RunningModelWire = z.object({
  name: z.string(),
  sizeBytes: z.number(),
  sizeVramBytes: z.number(),
});

// ---------------------------------------------------------------------------------------------
// UI -> agent
// ---------------------------------------------------------------------------------------------

const Rid = { requestId: z.string().min(1) };

// ---------------------------------------------------------------------------------------------
// Saved chats and structured logs
// ---------------------------------------------------------------------------------------------

/** One line of a saved chat. Replaying them through the chat reducer rebuilds the transcript. */
export const ChatRecord = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('user'), at: z.string(), taskId: z.string(), text: z.string() }),
  z.object({ kind: z.literal('event'), at: z.string(), taskId: z.string(), event: WireEvent }),
  z.object({
    kind: z.literal('finished'),
    at: z.string(),
    taskId: z.string(),
    status: z.enum(['done', 'aborted']),
    message: z.string(),
    reason: z.string().optional(),
    verified: z.boolean().nullable(),
    steps: z.number(),
    changedFiles: z.array(z.string()),
  }),
]);
export type ChatRecord = z.infer<typeof ChatRecord>;

export const ChatSummary = z.object({
  id: z.string(),
  /** First line of the first request. */
  title: z.string(),
  updatedAt: z.string(),
  tasks: z.number().int(),
});
export type ChatSummary = z.infer<typeof ChatSummary>;

/** A structured log line (raw prompt, raw reply, repair, handoff, …) for the debug panel. */
export const LogEntryWire = z.object({
  at: z.string(),
  kind: z.string(),
  taskId: z.string().optional(),
  data: z.unknown(),
  /** True when `data` was shortened to keep the message small. */
  truncated: z.boolean().optional(),
});
export type LogEntryWire = z.infer<typeof LogEntryWire>;

export const ClientMessage = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('hello'),
    protocolVersion: z.number().int().positive(),
    token: z.string(),
    client: z.string().optional(),
  }),
  z.object({
    type: z.literal('run_task'),
    taskId: z.string().min(1),
    task: z.string().min(1),
    settings: Settings.partial().optional(),
  }),
  z.object({ type: z.literal('stop'), taskId: z.string().optional() }),
  z.object({
    type: z.literal('approval_response'),
    approvalId: z.string().min(1),
    approved: z.boolean(),
  }),
  z.object({ type: z.literal('set_settings'), settings: Settings.partial() }),
  z.object({ type: z.literal('get_state') }),
  z.object({
    type: z.literal('changes_action'),
    action: z.enum(['accept', 'reject', 'accept_all', 'reject_all', 'undo']),
    path: z.string().optional(),
  }),
  z.object({
    type: z.literal('explain'),
    ...Rid,
    path: z.string().optional(),
    diff: z.string().optional(),
    note: z.string().optional(),
    line: z.number().int().optional(),
  }),
  z.object({ type: z.literal('list_models'), ...Rid }),
  z.object({
    type: z.literal('inline_edit'),
    ...Rid,
    path: z.string(),
    instruction: z.string().min(1).max(4000),
    /** The code to rewrite, and the text around it (taken from the editor, so unsaved edits count). */
    selection: z.string().max(60_000),
    before: z.string().max(20_000).default(''),
    after: z.string().max(20_000).default(''),
  }),
  z.object({ type: z.literal('chat_list'), ...Rid }),
  z.object({ type: z.literal('chat_open'), ...Rid, chatId: z.string().min(1) }),
  z.object({ type: z.literal('chat_new'), ...Rid }),
  z.object({ type: z.literal('chat_delete'), ...Rid, chatId: z.string().min(1) }),
  z.object({ type: z.literal('fs_list'), ...Rid, path: z.string() }),
  z.object({ type: z.literal('fs_read'), ...Rid, path: z.string() }),
  z.object({
    type: z.literal('fs_write'),
    ...Rid,
    path: z.string(),
    content: z.string(),
    /** Last modification time the editor saw; the write is refused if the file changed since. */
    expectedMtimeMs: z.number().optional(),
  }),
  z.object({
    type: z.literal('fs_create'),
    ...Rid,
    path: z.string(),
    kind: z.enum(['file', 'dir']),
  }),
  z.object({ type: z.literal('fs_rename'), ...Rid, from: z.string(), to: z.string() }),
  z.object({ type: z.literal('fs_delete'), ...Rid, path: z.string() }),
  z.object({ type: z.literal('ping') }),
]);
export type ClientMessage = z.infer<typeof ClientMessage>;

// ---------------------------------------------------------------------------------------------
// agent -> UI
// ---------------------------------------------------------------------------------------------

export const FileContent = z.object({
  path: z.string(),
  content: z.string(),
  eol: z.enum(['lf', 'crlf']),
  bom: z.boolean(),
  mtimeMs: z.number(),
  truncated: z.boolean(),
});
export type FileContent = z.infer<typeof FileContent>;

export const ServerMessage = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('hello_ack'),
    protocolVersion: z.number(),
    workspace: z.string(),
    settings: Settings,
    taskId: z.string().nullable(),
  }),
  z.object({ type: z.literal('event'), taskId: z.string(), event: WireEvent }),
  z.object({
    type: z.literal('approval_request'),
    approvalId: z.string(),
    taskId: z.string(),
    request: ApprovalRequestWire,
  }),
  z.object({ type: z.literal('approval_resolved'), approvalId: z.string(), approved: z.boolean() }),
  z.object({
    type: z.literal('task_finished'),
    taskId: z.string(),
    status: z.enum(['done', 'aborted']),
    reason: z.string().optional(),
    message: z.string(),
    changedFiles: z.array(z.string()),
    verified: z.boolean().nullable(),
    steps: z.number(),
  }),
  z.object({
    type: z.literal('changes'),
    pending: z.array(PendingChangeWire),
    canUndo: z.boolean(),
  }),
  z.object({ type: z.literal('insight'), entry: InsightEntry, requestId: z.string().optional() }),
  z.object({
    type: z.literal('notice'),
    level: z.enum(['info', 'warning', 'error']),
    message: z.string(),
  }),
  z.object({ type: z.literal('settings'), settings: Settings }),
  z.object({
    type: z.literal('chats'),
    requestId: z.string().optional(),
    /** Chat that new tasks are added to; null until the first task of a new chat. */
    current: z.string().nullable(),
    chats: z.array(ChatSummary),
  }),
  z.object({
    type: z.literal('chat_history'),
    requestId: z.string().optional(),
    chatId: z.string().nullable(),
    records: z.array(ChatRecord),
  }),
  z.object({ type: z.literal('log_entry'), entry: LogEntryWire }),
  z.object({
    type: z.literal('inline_edit_result'),
    requestId: z.string(),
    replacement: z.string(),
  }),
  z.object({
    type: z.literal('models'),
    requestId: z.string(),
    installed: z.array(InstalledModelWire),
    running: z.array(RunningModelWire),
    budgetBytes: z.number(),
    selected: z.string().optional(),
    error: z.string().optional(),
  }),
  z.object({
    type: z.literal('fs_listing'),
    requestId: z.string(),
    path: z.string(),
    entries: z.array(FsEntry),
  }),
  z.object({ type: z.literal('fs_file'), requestId: z.string(), file: FileContent }),
  z.object({
    type: z.literal('fs_ok'),
    requestId: z.string(),
    path: z.string().optional(),
    mtimeMs: z.number().optional(),
  }),
  z.object({ type: z.literal('fs_changed'), paths: z.array(z.string()) }),
  z.object({
    type: z.literal('error'),
    requestId: z.string().optional(),
    code: z.string(),
    message: z.string(),
  }),
  z.object({ type: z.literal('pong') }),
]);
export type ServerMessage = z.infer<typeof ServerMessage>;

/** Printed by the sidecar on stdout once it is listening; the Tauri shell parses this line. */
export const READY_PREFIX = 'LOCALPILOT_READY ';
export const ReadyInfo = z.object({
  port: z.number().int(),
  token: z.string(),
  protocolVersion: z.number(),
  workspace: z.string(),
});
export type ReadyInfo = z.infer<typeof ReadyInfo>;
