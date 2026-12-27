import { PROTOCOL_VERSION } from '@localpilot/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeSocket } from '../testing/fake-socket.js';
import { useApp } from './store.js';

const settings = {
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
const sock = () => FakeSocket.instances.at(-1) as FakeSocket;

/** Connects the store to a fake sidecar and answers the requests it makes on connect. */
async function connectStore() {
  window.history.pushState({}, '', '/?port=1&token=tok');
  useApp.getState().connectDev();
  await vi.advanceTimersByTimeAsync(0);
  sock().open();
  sock().receive({
    type: 'hello_ack',
    protocolVersion: PROTOCOL_VERSION,
    workspace: '/work/demo',
    taskId: null,
    settings,
  });
  await vi.advanceTimersByTimeAsync(0);
  return sock();
}

const sentOf = (s: FakeSocket, type: string) => s.sent.filter((m) => m.type === type);

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.instances = [];
  vi.stubGlobal('WebSocket', FakeSocket);
  useApp.setState({
    tabs: [],
    activeTab: undefined,
    tree: {},
    expanded: {},
    changes: [],
    insights: [],
    debug: [],
    toasts: [],
    taskId: null,
    reviewPath: undefined,
  });
  useApp.setState({ task: { items: [], live: '', step: 0 } });
});
afterEach(() => {
  useApp.getState().disconnect();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('app store with a fake sidecar', () => {
  it('connects, learns the workspace and asks for the root listing and models', async () => {
    const s = await connectStore();
    const st = useApp.getState();
    expect(st.status).toBe('connected');
    expect(st.workspace).toBe('/work/demo');
    expect(sentOf(s, 'fs_list')[0]).toMatchObject({ path: '' });
    expect(sentOf(s, 'list_models')).toHaveLength(1);
  });

  it('runs a task: sends run_task, streams events into the chat, and finishes', async () => {
    const s = await connectStore();
    useApp.getState().runTask('  fix the bug  ');
    const run = sentOf(s, 'run_task')[0];
    expect(run).toMatchObject({ task: 'fix the bug' });
    const taskId = run?.taskId as string;
    expect(useApp.getState().taskId).toBe(taskId);
    expect(useApp.getState().task.items[0]).toMatchObject({ kind: 'user', text: 'fix the bug' });

    // a second task is ignored while one runs
    useApp.getState().runTask('another');
    expect(sentOf(s, 'run_task')).toHaveLength(1);

    s.receive({
      type: 'event',
      taskId,
      event: { type: 'tool_call', step: 1, tool: 'read_file', args: { path: 'a.ts' } },
    });
    s.receive({
      type: 'event',
      taskId,
      event: { type: 'done', step: 2, final: 'Done!', verified: true },
    });
    s.receive({
      type: 'task_finished',
      taskId,
      status: 'done',
      message: 'Done!',
      changedFiles: [],
      verified: true,
      steps: 2,
    });
    const st = useApp.getState();
    expect(st.taskId).toBeNull();
    expect(st.task.items.map((i) => i.kind)).toEqual(['user', 'tool', 'final']); // no duplicate final
  });

  it('shows a failure that arrives only as task_finished (model server down)', async () => {
    const s = await connectStore();
    useApp.getState().runTask('do it');
    const taskId = sentOf(s, 'run_task')[0]?.taskId as string;
    s.receive({
      type: 'task_finished',
      taskId,
      status: 'aborted',
      message: 'Cannot reach Ollama',
      changedFiles: [],
      verified: null,
      steps: 0,
      reason: 'model_error',
    });
    expect(useApp.getState().task.items.at(-1)).toMatchObject({
      kind: 'final',
      aborted: true,
      text: 'Cannot reach Ollama',
    });
  });

  it('approval requests appear in the chat and answers go back with their id', async () => {
    const s = await connectStore();
    s.receive({
      type: 'approval_request',
      approvalId: 'ap-1',
      taskId: 't',
      request: {
        kind: 'command',
        tool: 'run_terminal_command',
        command: 'npm test',
        risk: 'read_only',
        reasons: [],
        reason: 'ask-always mode',
      },
    });
    expect(useApp.getState().task.items.at(-1)).toMatchObject({
      kind: 'approval',
      status: 'pending',
    });
    useApp.getState().answerApproval('ap-1', true);
    expect(sentOf(s, 'approval_response')[0]).toMatchObject({ approvalId: 'ap-1', approved: true });
    s.receive({ type: 'approval_resolved', approvalId: 'ap-1', approved: true });
    expect(useApp.getState().task.items.at(-1)).toMatchObject({ status: 'approved' });
  });

  it('tracks pending changes and clears a review that no longer exists', async () => {
    const s = await connectStore();
    s.receive({
      type: 'changes',
      pending: [{ path: 'a.ts', diff: '-a\n+b', isNewFile: false, original: 'a', current: 'b' }],
      canUndo: true,
    });
    useApp.getState().review('a.ts');
    expect(useApp.getState().reviewPath).toBe('a.ts');
    useApp.getState().changesAction('accept', 'a.ts');
    expect(sentOf(s, 'changes_action')[0]).toMatchObject({ action: 'accept', path: 'a.ts' });
    s.receive({ type: 'changes', pending: [], canUndo: true });
    expect(useApp.getState().reviewPath).toBeUndefined();
    expect(useApp.getState().canUndo).toBe(true);
  });

  it('opens files, tracks edits as dirty, saves with the mtime, and reloads clean tabs on external changes', async () => {
    const s = await connectStore();
    const open = useApp.getState().openFile('a.ts', 3);
    await vi.advanceTimersByTimeAsync(0);
    const readReq = sentOf(s, 'fs_read')[0];
    s.receive({
      type: 'fs_file',
      requestId: readReq?.requestId,
      file: {
        path: 'a.ts',
        content: 'one\n',
        eol: 'lf',
        bom: false,
        mtimeMs: 10,
        truncated: false,
      },
    });
    await open;
    expect(useApp.getState().activeTab).toBe('a.ts');
    expect(useApp.getState().tabs[0]).toMatchObject({
      path: 'a.ts',
      content: 'one\n',
      reveal: { line: 3 },
    });

    useApp.getState().editTab('a.ts', 'two\n');
    const save = useApp.getState().saveTab('a.ts');
    await vi.advanceTimersByTimeAsync(0);
    const write = sentOf(s, 'fs_write')[0];
    expect(write).toMatchObject({ path: 'a.ts', content: 'two\n', expectedMtimeMs: 10 });
    s.receive({ type: 'fs_ok', requestId: write?.requestId, path: 'a.ts', mtimeMs: 11 });
    await save;
    expect(useApp.getState().tabs[0]).toMatchObject({ saved: 'two\n', mtimeMs: 11 });

    // external change on a clean tab: reread and replaced silently
    s.receive({ type: 'fs_changed', paths: ['a.ts'] });
    await vi.advanceTimersByTimeAsync(0);
    const reread = sentOf(s, 'fs_read')[1];
    s.receive({
      type: 'fs_file',
      requestId: reread?.requestId,
      file: {
        path: 'a.ts',
        content: 'from agent\n',
        eol: 'lf',
        bom: false,
        mtimeMs: 12,
        truncated: false,
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(useApp.getState().tabs[0]).toMatchObject({
      content: 'from agent\n',
      externalChange: false,
    });
  });

  it('keeps unsaved edits and flags the tab when the file changes on disk', async () => {
    const s = await connectStore();
    useApp.setState({
      tabs: [
        {
          path: 'a.ts',
          content: 'mine',
          saved: 'orig',
          mtimeMs: 1,
          eol: 'lf',
          externalChange: false,
        },
      ],
      activeTab: 'a.ts',
    });
    s.receive({ type: 'fs_changed', paths: ['a.ts'] });
    await vi.advanceTimersByTimeAsync(0);
    const reread = sentOf(s, 'fs_read').at(-1);
    s.receive({
      type: 'fs_file',
      requestId: reread?.requestId,
      file: {
        path: 'a.ts',
        content: 'theirs',
        eol: 'lf',
        bom: false,
        mtimeMs: 2,
        truncated: false,
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(useApp.getState().tabs[0]).toMatchObject({ content: 'mine', externalChange: true });
  });

  it('sends cleared settings as empty strings so the server really clears them', async () => {
    const s = await connectStore();
    useApp.getState().updateSettings({ model: undefined, mode: 'auto' });
    expect(sentOf(s, 'set_settings')[0]).toMatchObject({ settings: { model: '', mode: 'auto' } });
    expect(useApp.getState().settings.mode).toBe('auto');
  });

  it('toggles insight through settings', async () => {
    const s = await connectStore();
    useApp.getState().setInsight(true);
    expect(useApp.getState().insightOn).toBe(true);
    expect(sentOf(s, 'set_settings')[0]).toMatchObject({ settings: { insight: true } });
  });

  it('shows error toasts for unsolicited agent errors', async () => {
    const s = await connectStore();
    s.receive({ type: 'error', code: 'busy', message: 'A task is already running.' });
    expect(useApp.getState().toasts.at(-1)).toMatchObject({
      level: 'error',
      text: 'A task is already running.',
    });
  });

  it('restores the transcript from chat_history and tracks the chat list', async () => {
    const s = await connectStore();
    s.receive({
      type: 'chats',
      current: 'c1',
      chats: [{ id: 'c1', title: 'fix add', updatedAt: '2026-01-01T00:00:00Z', tasks: 1 }],
    });
    s.receive({
      type: 'chat_history',
      chatId: 'c1',
      records: [
        { kind: 'user', at: 't', taskId: 'a', text: 'fix add' },
        {
          kind: 'finished',
          at: 't',
          taskId: 'a',
          status: 'done',
          message: 'Fixed',
          verified: true,
          steps: 2,
          changedFiles: [],
        },
      ],
    });
    const st = useApp.getState();
    expect(st.currentChat).toBe('c1');
    expect(st.chats).toHaveLength(1);
    expect(st.task.items.map((i) => i.kind)).toEqual(['user', 'final']);

    useApp.getState().chatOpen('c1');
    useApp.getState().chatNew();
    useApp.getState().chatDelete('c1');
    expect(s.sent.filter((m) => String(m.type).startsWith('chat_')).map((m) => m.type)).toEqual([
      'chat_open',
      'chat_new',
      'chat_delete',
    ]);
  });

  it('flags a task the sidecar lost, but not one that is still running', async () => {
    const s = await connectStore();
    const unfinished = { kind: 'user', at: 't', taskId: 'a', text: 'x' } as const;
    s.receive({ type: 'chat_history', chatId: 'c', records: [unfinished] });
    expect(useApp.getState().task.items.at(-1)).toMatchObject({ kind: 'info', level: 'warning' });

    useApp.setState({ taskId: 'a' });
    s.receive({ type: 'chat_history', chatId: 'c', records: [unfinished] });
    expect(useApp.getState().task.items.map((i) => i.kind)).toEqual(['user']);
  });

  it('collects structured log entries, and retries the last request after a model error', async () => {
    const s = await connectStore();
    s.receive({
      type: 'log_entry',
      entry: { at: 't', kind: 'prompt', taskId: 'a', data: { step: 1 } },
    });
    expect(useApp.getState().logs).toHaveLength(1);
    useApp.getState().clearLogs();
    expect(useApp.getState().logs).toEqual([]);

    useApp.getState().runTask('fix it');
    const first = sentOf(s, 'run_task')[0]?.taskId as string;
    s.receive({
      type: 'task_finished',
      taskId: first,
      status: 'aborted',
      reason: 'model_error',
      message: 'Cannot reach Ollama',
      changedFiles: [],
      verified: null,
      steps: 0,
    });
    expect(useApp.getState().task.items.at(-1)).toMatchObject({ retryable: true });
    useApp.getState().retryLastTask();
    expect(sentOf(s, 'run_task')).toHaveLength(2);
    expect(sentOf(s, 'run_task')[1]).toMatchObject({ task: 'fix it' });
  });

  it('keeps checking the model server while it is down', async () => {
    const s = await connectStore();
    const asked = () => sentOf(s, 'list_models').length;
    const before = asked();
    const refresh = useApp.getState().refreshModels();
    await vi.advanceTimersByTimeAsync(0);
    const req = sentOf(s, 'list_models').at(-1);
    s.receive({
      type: 'models',
      requestId: req?.requestId,
      installed: [],
      running: [],
      budgetBytes: 1,
      error: 'Cannot reach Ollama',
    });
    await refresh;
    expect(asked()).toBe(before + 1);
    await vi.advanceTimersByTimeAsync(5100);
    expect(asked()).toBe(before + 2);
  });

  it('runs an inline edit: request, review, and error / cancel handling', async () => {
    const s = await connectStore();
    const target = {
      path: 'a.ts',
      range: { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 9 },
      selection: 'let x = 1',
      before: '',
      after: '\n',
    };
    useApp.getState().openInlineEdit(target);
    expect(useApp.getState().inlineEdit?.phase).toBe('input');

    // empty instruction does nothing
    await useApp.getState().submitInlineEdit();
    expect(sentOf(s, 'inline_edit')).toHaveLength(0);

    useApp.setState((st) => ({
      inlineEdit: st.inlineEdit && { ...st.inlineEdit, instruction: ' make it const ' },
    }));
    const pending = useApp.getState().submitInlineEdit();
    expect(useApp.getState().inlineEdit?.phase).toBe('loading');
    await vi.advanceTimersByTimeAsync(0);
    const sent = sentOf(s, 'inline_edit')[0];
    expect(sent).toMatchObject({
      path: 'a.ts',
      instruction: 'make it const',
      selection: 'let x = 1',
    });
    s.receive({
      type: 'inline_edit_result',
      requestId: sent?.requestId,
      replacement: 'const x = 1',
    });
    await pending;
    expect(useApp.getState().inlineEdit).toMatchObject({
      phase: 'review',
      replacement: 'const x = 1',
    });

    // a failure returns to the input with the message
    useApp.setState((st) => ({
      inlineEdit: st.inlineEdit && { ...st.inlineEdit, phase: 'input' },
    }));
    const failing = useApp.getState().submitInlineEdit();
    await vi.advanceTimersByTimeAsync(0);
    const second = sentOf(s, 'inline_edit')[1];
    s.receive({
      type: 'error',
      requestId: second?.requestId,
      code: 'inline_edit_failed',
      message: 'The model returned no code.',
    });
    await failing;
    expect(useApp.getState().inlineEdit).toMatchObject({
      phase: 'input',
      error: 'The model returned no code.',
    });

    // closing while loading ignores the late answer
    const late = useApp.getState().submitInlineEdit();
    await vi.advanceTimersByTimeAsync(0);
    const third = sentOf(s, 'inline_edit')[2];
    useApp.getState().closeInlineEdit();
    s.receive({ type: 'inline_edit_result', requestId: third?.requestId, replacement: 'zzz' });
    await late;
    expect(useApp.getState().inlineEdit).toBeUndefined();
  });

  it('refuses to start an inline edit while a task runs', async () => {
    await connectStore();
    useApp.setState({ taskId: 'busy' });
    useApp
      .getState()
      .openInlineEdit({
        path: 'a',
        range: { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1 },
        selection: '',
        before: '',
        after: '',
      });
    expect(useApp.getState().inlineEdit).toBeUndefined();
    expect(useApp.getState().toasts.at(-1)?.level).toBe('warning');
  });
});
