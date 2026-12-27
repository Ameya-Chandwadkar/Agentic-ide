import { create } from 'zustand';
import {
  type ApprovalRequestWire,
  type ChatSummary,
  DEFAULT_SETTINGS,
  type FsEntry,
  type InsightEntry,
  type LogEntryWire,
  type PendingChangeWire,
  type ServerMessage,
  type Settings,
} from '@localpilot/protocol';
import { AgentConnection, type ConnectionStatus, type Endpoint } from '../lib/connection.js';
import { askConfirm } from '../lib/dialogs.js';
import { dirName } from '../lib/language.js';
import { desktop, endpointFromLocation, endpointOf, isTauri, listen } from '../lib/platform.js';
import {
  addApproval,
  addFinal,
  addInfo,
  addUser,
  applyEvent,
  emptyTask,
  replayRecords,
  resolveApproval,
  type TaskView,
} from './chat.js';
import {
  type Tab,
  isDirty,
  nextActive,
  renameTabs,
  tabFromFile,
  upsertTab,
  withDiskContent,
} from './tabs.js';

export interface ModelsView {
  installed: { name: string; sizeBytes?: number | undefined }[];
  running: { name: string; sizeBytes: number; sizeVramBytes: number }[];
  budgetBytes: number;
  selected?: string | undefined;
  error?: string | undefined;
}

export type RightTab = 'agent' | 'insight' | 'changes' | 'debug';

export interface Toast {
  id: number;
  level: 'info' | 'warning' | 'error';
  text: string;
}

export interface InlineEditState {
  path: string;
  /** Monaco range (1-based) of the code being rewritten. */
  range: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number };
  selection: string;
  before: string;
  after: string;
  instruction: string;
  phase: 'input' | 'loading' | 'review';
  replacement?: string | undefined;
  error?: string | undefined;
}

export interface DebugLine {
  at: number;
  dir: 'in' | 'out' | 'note';
  text: string;
}

export interface AppState {
  status: ConnectionStatus;
  statusDetail?: string | undefined;
  workspace?: string | undefined;
  recent: string[];
  settings: Settings;
  models?: ModelsView | undefined;
  /** Lazy file tree: directory path ('' = root) -> entries. */
  tree: Record<string, FsEntry[]>;
  expanded: Record<string, boolean>;
  tabs: Tab[];
  activeTab?: string | undefined;
  /** File whose pending change is shown in the diff editor. */
  reviewPath?: string | undefined;
  task: TaskView;
  taskId: string | null;
  changes: PendingChangeWire[];
  canUndo: boolean;
  insights: InsightEntry[];
  insightOn: boolean;
  rightTab: RightTab;
  showExplorer: boolean;
  showBottom: boolean;
  toasts: Toast[];
  debug: DebugLine[];
  /** Structured log entries (raw prompts and replies, repairs, handoffs) from the agent. */
  logs: LogEntryWire[];
  chats: ChatSummary[];
  currentChat: string | null;
  inlineEdit?: InlineEditState | undefined;

  // actions
  openFolder(path?: string): Promise<void>;
  connectDev(): void;
  disconnect(): void;
  setRightTab(t: RightTab): void;
  toggleExplorer(): void;
  toggleBottom(): void;
  toast(level: Toast['level'], text: string): void;
  dismissToast(id: number): void;
  updateSettings(patch: Partial<Settings>): void;
  refreshModels(): Promise<void>;
  loadDir(path: string): Promise<void>;
  toggleDir(path: string): Promise<void>;
  openFile(path: string, line?: number): Promise<void>;
  closeTab(path: string): Promise<void>;
  setActiveTab(path: string): void;
  editTab(path: string, content: string): void;
  saveTab(path: string): Promise<void>;
  reloadTab(path: string): Promise<void>;
  keepMine(path: string): void;
  createEntry(path: string, kind: 'file' | 'dir'): Promise<void>;
  renameEntry(from: string, to: string): Promise<void>;
  deleteEntry(path: string): Promise<void>;
  runTask(text: string): void;
  stopTask(): void;
  retryLastTask(): void;
  chatNew(): void;
  chatOpen(chatId: string): void;
  chatDelete(chatId: string): void;
  clearLogs(): void;
  openInlineEdit(state: Omit<InlineEditState, 'instruction' | 'phase'>): void;
  submitInlineEdit(): Promise<void>;
  closeInlineEdit(): void;
  answerApproval(approvalId: string, approved: boolean): void;
  changesAction(
    action: 'accept' | 'reject' | 'accept_all' | 'reject_all' | 'undo',
    path?: string,
  ): void;
  review(path: string | undefined): void;
  explain(input: { path?: string; diff?: string; line?: number; note?: string }): void;
  setInsight(on: boolean): void;
}

const RECENT_KEY = 'localpilot.recent';
const loadRecent = (): string[] => {
  try {
    return JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]') as string[];
  } catch {
    return [];
  }
};

let toastId = 0;
let taskCounter = 0;
let revealNonce = 0;
let conn: AgentConnection | undefined;
let modelsRetry: ReturnType<typeof setTimeout> | undefined;
let sidecarEndpoint: Endpoint | null = null;
const unlisteners: (() => void)[] = [];

export const useApp = create<AppState>((set, get) => {
  const note = (text: string) =>
    set((s) => ({ debug: [...s.debug.slice(-499), { at: Date.now(), dir: 'note', text }] }));

  const handle = (msg: ServerMessage) => {
    switch (msg.type) {
      case 'hello_ack':
        set({
          workspace: msg.workspace,
          settings: msg.settings,
          taskId: msg.taskId,
          insightOn: msg.settings.insight,
        });
        void get().loadDir('');
        void get().refreshModels();
        return;
      case 'settings':
        set({ settings: msg.settings, insightOn: msg.settings.insight });
        return;
      case 'event':
        set((s) => ({ task: applyEvent(s.task, msg.event) }));
        if (msg.event.type === 'model_swap') void get().refreshModels();
        return;
      case 'approval_request':
        set((s) => ({ task: addApproval(s.task, msg.approvalId, msg.request), rightTab: 'agent' }));
        return;
      case 'approval_resolved':
        set((s) => ({ task: resolveApproval(s.task, msg.approvalId, msg.approved) }));
        return;
      case 'chats':
        set({ chats: msg.chats, currentChat: msg.current });
        return;
      case 'chat_history': {
        const { view, unfinished } = replayRecords(msg.records);
        const running = get().taskId !== null;
        set({
          task:
            unfinished !== undefined && !running
              ? addInfo(view, 'warning', 'The agent stopped before this task finished.')
              : view,
        });
        return;
      }
      case 'log_entry':
        set((s) => ({ logs: [...s.logs.slice(-299), msg.entry] }));
        return;
      case 'task_finished':
        set((s) => {
          const settled = { ...s.task, live: '', working: undefined, swapping: undefined };
          // Failures before the first agent step (model server down, model too big) arrive only here.
          const alreadyShown = settled.items.at(-1)?.kind === 'final';
          return {
            taskId: null,
            task: alreadyShown
              ? settled
              : addFinal(
                  settled,
                  msg.message,
                  msg.status === 'aborted',
                  msg.reason === 'model_error',
                ),
          };
        });
        void get().refreshModels();
        return;
      case 'changes':
        set((s) => ({
          changes: msg.pending,
          canUndo: msg.canUndo,
          reviewPath:
            s.reviewPath && msg.pending.some((c) => c.path === s.reviewPath)
              ? s.reviewPath
              : undefined,
        }));
        return;
      case 'insight':
        set((s) => ({ insights: [...s.insights.slice(-199), msg.entry] }));
        return;
      case 'notice':
        get().toast(msg.level, msg.message);
        return;
      case 'models':
        set({
          models: {
            installed: msg.installed,
            running: msg.running,
            budgetBytes: msg.budgetBytes,
            selected: msg.selected,
            error: msg.error,
          },
        });
        return;
      case 'fs_changed':
        void onFsChanged(msg.paths);
        return;
      case 'error':
        if (msg.requestId === undefined || /^c[nod]-/.test(msg.requestId)) {
          get().toast('error', msg.message);
          if (msg.code === 'agent_crash' || msg.code === 'model_backend') {
            set((s) => ({ task: addInfo(s.task, 'error', msg.message) }));
          }
        }
        return;
      default:
        return;
    }
  };

  const onFsChanged = async (paths: string[]) => {
    const s = get();
    const dirs = new Set(paths.map(dirName));
    for (const d of dirs) if (d in s.tree) void get().loadDir(d);
    for (const p of paths) {
      const tab = s.tabs.find((t) => t.path === p);
      if (!tab) continue;
      try {
        const reply = await conn?.request({ type: 'fs_read', path: p });
        if (reply?.type !== 'fs_file') continue;
        const file = reply.file;
        set((cur) => ({
          tabs: cur.tabs.map((t) => (t.path === p ? withDiskContent(t, file) : t)),
        }));
      } catch {
        // Deleted or unreadable: leave the tab as it is.
      }
    }
  };

  const connect = (resolve: () => Promise<Endpoint | null>) => {
    conn?.stop();
    conn = new AgentConnection({
      resolve,
      onMessage: handle,
      onStatus: (status, detail) => set({ status, statusDetail: detail }),
      onTraffic: (dir, text) =>
        set((s) => ({
          debug: [...s.debug.slice(-499), { at: Date.now(), dir, text: text.slice(0, 4000) }],
        })),
    });
    conn.start();
  };

  const req = async (msg: Parameters<AgentConnection['request']>[0]) => {
    if (!conn) throw new Error('Not connected to the agent.');
    return conn.request(msg);
  };

  const fail = (err: unknown) =>
    get().toast('error', err instanceof Error ? err.message : String(err));

  return {
    status: 'idle',
    recent: loadRecent(),
    settings: DEFAULT_SETTINGS,
    tree: {},
    expanded: {},
    tabs: [],
    task: emptyTask(),
    taskId: null,
    changes: [],
    canUndo: false,
    insights: [],
    insightOn: false,
    rightTab: 'agent',
    showExplorer: true,
    showBottom: true,
    toasts: [],
    debug: [],
    logs: [],
    chats: [],
    currentChat: null,

    async openFolder(path) {
      try {
        const folder = path ?? (await desktop.pickFolder());
        if (!folder) return;
        set({
          tree: {},
          expanded: {},
          tabs: [],
          activeTab: undefined,
          reviewPath: undefined,
          task: emptyTask(),
          changes: [],
          insights: [],
          status: 'connecting',
        });
        void desktop.ensureOllama().then(
          (r) => !r.running && get().toast('warning', r.message),
          () => undefined,
        );
        const info = await desktop.openWorkspace(folder);
        sidecarEndpoint = endpointOf(info);
        const recent = [folder, ...get().recent.filter((r) => r !== folder)].slice(0, 8);
        localStorage.setItem(RECENT_KEY, JSON.stringify(recent));
        set({ recent });
        connect(async () => {
          // A restarted sidecar listens on a new port with a new token.
          const latest = await desktop.sidecarInfo().catch(() => null);
          if (latest) sidecarEndpoint = endpointOf(latest);
          return latest ? endpointOf(latest) : null;
        });
        if (unlisteners.length === 0) {
          unlisteners.push(
            await listen<string>('sidecar-error', (m) => get().toast('error', m)),
            await listen<number>('sidecar-restarting', () => note('Agent exited; restarting…')),
            await listen<string>('sidecar-log', (l) => note(`[agent] ${l}`)),
          );
        }
      } catch (err) {
        set({ status: 'failed', statusDetail: err instanceof Error ? err.message : String(err) });
        fail(err);
      }
    },

    connectDev() {
      const ep = endpointFromLocation(window.location.search);
      if (!ep) return;
      sidecarEndpoint = ep;
      connect(() => Promise.resolve(ep));
    },

    disconnect() {
      if (modelsRetry) clearTimeout(modelsRetry);
      modelsRetry = undefined;
      conn?.stop();
      conn = undefined;
      set({ status: 'idle', workspace: undefined });
    },

    setRightTab: (rightTab) => set({ rightTab }),
    toggleExplorer: () => set((s) => ({ showExplorer: !s.showExplorer })),
    toggleBottom: () => set((s) => ({ showBottom: !s.showBottom })),

    toast(level, text) {
      const id = ++toastId;
      set((s) => ({ toasts: [...s.toasts.slice(-3), { id, level, text }] }));
      if (level !== 'error') setTimeout(() => get().dismissToast(id), 6000);
    },
    dismissToast: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),

    updateSettings(patch) {
      set((s) => ({ settings: { ...s.settings, ...patch } })); // optimistic; the server echoes the truth
      // JSON drops `undefined`, so "clear this setting" travels as an empty string.
      const wire: Partial<Settings> = { ...patch };
      for (const key of ['model', 'endpoint', 'embeddingModel'] as const)
        if (key in patch && patch[key] === undefined) wire[key] = '';
      conn?.send({ type: 'set_settings', settings: wire });
    },

    async refreshModels() {
      if (modelsRetry) {
        clearTimeout(modelsRetry);
        modelsRetry = undefined;
      }
      try {
        const reply = await req({ type: 'list_models' });
        if (reply.type === 'models') {
          // While the model server is down keep checking, so the status recovers by itself.
          if (reply.error && conn) modelsRetry = setTimeout(() => void get().refreshModels(), 5000);
          set({
            models: {
              installed: reply.installed,
              running: reply.running,
              budgetBytes: reply.budgetBytes,
              selected: reply.selected,
              error: reply.error,
            },
          });
        }
      } catch {
        /* the status bar shows the last known state */
      }
    },

    async loadDir(path) {
      try {
        const reply = await req({ type: 'fs_list', path });
        if (reply.type === 'fs_listing')
          set((s) => ({ tree: { ...s.tree, [path]: reply.entries } }));
      } catch (err) {
        if (path === '') fail(err);
      }
    },

    async toggleDir(path) {
      const open = !get().expanded[path];
      set((s) => ({ expanded: { ...s.expanded, [path]: open } }));
      if (open && !(path in get().tree)) await get().loadDir(path);
    },

    async openFile(path, line) {
      const existing = get().tabs.find((t) => t.path === path);
      if (existing) {
        set((s) => ({
          activeTab: path,
          reviewPath: undefined,
          tabs: line
            ? upsertTab(s.tabs, { ...existing, reveal: { line, nonce: ++revealNonce } })
            : s.tabs,
        }));
        return;
      }
      try {
        const reply = await req({ type: 'fs_read', path });
        if (reply.type !== 'fs_file') return;
        const tab = {
          ...tabFromFile(reply.file),
          ...(line ? { reveal: { line, nonce: ++revealNonce } } : {}),
        };
        set((s) => ({ tabs: upsertTab(s.tabs, tab), activeTab: path, reviewPath: undefined }));
      } catch (err) {
        fail(err);
      }
    },

    async closeTab(path) {
      const tab = get().tabs.find((t) => t.path === path);
      if (tab && isDirty(tab)) {
        const ok = await askConfirm('Unsaved changes', `Discard unsaved changes to ${path}?`, {
          confirmLabel: 'Discard',
          danger: true,
        });
        if (!ok) return;
      }
      set((s) => ({
        tabs: s.tabs.filter((t) => t.path !== path),
        activeTab: nextActive(s.tabs, path, s.activeTab),
      }));
    },

    setActiveTab: (path) => set({ activeTab: path, reviewPath: undefined }),

    editTab: (path, content) =>
      set((s) => ({
        tabs: s.tabs.map((t) => (t.path === path && t.content !== content ? { ...t, content } : t)),
      })),

    async saveTab(path) {
      const tab = get().tabs.find((t) => t.path === path);
      if (!tab || !isDirty(tab)) return;
      const content = tab.content;
      try {
        const reply = await req({ type: 'fs_write', path, content, expectedMtimeMs: tab.mtimeMs });
        if (reply.type === 'fs_ok') {
          set((s) => ({
            tabs: s.tabs.map((t) =>
              t.path === path
                ? {
                    ...t,
                    saved: content,
                    mtimeMs: reply.mtimeMs ?? t.mtimeMs,
                    externalChange: false,
                  }
                : t,
            ),
          }));
        }
      } catch (err) {
        const text = err instanceof Error ? err.message : String(err);
        if (/changed on disk/.test(text))
          set((s) => ({
            tabs: s.tabs.map((t) => (t.path === path ? { ...t, externalChange: true } : t)),
          }));
        fail(err);
      }
    },

    async reloadTab(path) {
      try {
        const reply = await req({ type: 'fs_read', path });
        if (reply.type === 'fs_file')
          set((s) => ({
            tabs: upsertTab(s.tabs, {
              ...tabFromFile(reply.file),
              ...(s.tabs.find((t) => t.path === path)?.reveal ? {} : {}),
            }),
          }));
      } catch (err) {
        fail(err);
      }
    },

    keepMine(path) {
      // Accept the disk's mtime so the next save is allowed to overwrite it.
      void (async () => {
        try {
          const reply = await req({ type: 'fs_read', path });
          if (reply.type === 'fs_file') {
            set((s) => ({
              tabs: s.tabs.map((t) =>
                t.path === path
                  ? {
                      ...t,
                      mtimeMs: reply.file.mtimeMs,
                      saved: reply.file.content,
                      externalChange: false,
                    }
                  : t,
              ),
            }));
          }
        } catch (err) {
          fail(err);
        }
      })();
    },

    async createEntry(path, kind) {
      try {
        await req({ type: 'fs_create', path, kind });
        await get().loadDir(dirName(path));
        if (kind === 'file') await get().openFile(path);
      } catch (err) {
        fail(err);
      }
    },

    async renameEntry(from, to) {
      try {
        await req({ type: 'fs_rename', from, to });
        set((s) => ({
          tabs: renameTabs(s.tabs, from, to),
          activeTab: s.activeTab && renameTabs([{ path: s.activeTab } as Tab], from, to)[0]?.path,
        }));
        await Promise.all([get().loadDir(dirName(from)), get().loadDir(dirName(to))]);
      } catch (err) {
        fail(err);
      }
    },

    async deleteEntry(path) {
      const ok = await askConfirm('Delete', `Delete ${path}? This cannot be undone.`, {
        confirmLabel: 'Delete',
        danger: true,
      });
      if (!ok) return;
      try {
        await req({ type: 'fs_delete', path });
        set((s) => ({
          tabs: s.tabs.filter((t) => t.path !== path && !t.path.startsWith(`${path}/`)),
        }));
        await get().loadDir(dirName(path));
      } catch (err) {
        fail(err);
      }
    },

    runTask(text) {
      const trimmed = text.trim();
      if (!trimmed || get().taskId) return;
      const taskId = `task-${Date.now()}-${++taskCounter}`;
      if (!conn?.send({ type: 'run_task', taskId, task: trimmed })) {
        get().toast('error', 'Not connected to the agent.');
        return;
      }
      set((s) => ({ taskId, task: { ...addUser(s.task, trimmed), live: '' }, rightTab: 'agent' }));
    },

    retryLastTask() {
      const last = get().task.items.findLast((i) => i.kind === 'user');
      if (last?.kind === 'user') get().runTask(last.text);
    },
    chatNew() {
      conn?.send({ type: 'chat_new', requestId: `cn-${Date.now()}` });
    },
    chatOpen(chatId) {
      conn?.send({ type: 'chat_open', requestId: `co-${Date.now()}`, chatId });
    },
    chatDelete(chatId) {
      conn?.send({ type: 'chat_delete', requestId: `cd-${Date.now()}`, chatId });
    },
    clearLogs() {
      set({ logs: [] });
    },
    openInlineEdit(state) {
      if (get().taskId) {
        get().toast('warning', 'The agent is working. Wait for it or press Stop first.');
        return;
      }
      set({ inlineEdit: { ...state, instruction: '', phase: 'input' } });
    },
    async submitInlineEdit() {
      const cur = get().inlineEdit;
      if (!cur || cur.phase === 'loading' || !cur.instruction.trim()) return;
      set({ inlineEdit: { ...cur, phase: 'loading', error: undefined } });
      const stillThis = () => get().inlineEdit?.phase === 'loading';
      try {
        const reply = await req({
          type: 'inline_edit',
          path: cur.path,
          instruction: cur.instruction.trim(),
          selection: cur.selection,
          before: cur.before,
          after: cur.after,
        });
        if (!stillThis() || reply.type !== 'inline_edit_result') return;
        set((s) => ({
          inlineEdit: s.inlineEdit && {
            ...s.inlineEdit,
            phase: 'review',
            replacement: reply.replacement,
          },
        }));
      } catch (err) {
        if (!stillThis()) return; // cancelled meanwhile
        set((s) => ({
          inlineEdit: s.inlineEdit && {
            ...s.inlineEdit,
            phase: 'input',
            error: err instanceof Error ? err.message : String(err),
          },
        }));
      }
    },
    closeInlineEdit() {
      set({ inlineEdit: undefined });
    },
    stopTask() {
      conn?.send({ type: 'stop' });
    },

    answerApproval(approvalId, approved) {
      conn?.send({ type: 'approval_response', approvalId, approved });
    },

    changesAction(action, path) {
      conn?.send({ type: 'changes_action', action, ...(path ? { path } : {}) });
    },

    review: (path) => set({ reviewPath: path }),

    explain(input) {
      set({ rightTab: 'insight' });
      void req({ type: 'explain', ...input }).catch(fail);
    },

    setInsight(on) {
      set({ insightOn: on });
      get().updateSettings({ insight: on });
    },
  };
});

export type { ApprovalRequestWire };
export { isTauri };
/** Exposed for tests. */
export const __testing = {
  setConnection: (c: AgentConnection | undefined) => (conn = c),
  endpoint: () => sidecarEndpoint,
};
