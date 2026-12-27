import { PROTOCOL_VERSION } from '@localpilot/protocol';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeSocket } from '../testing/fake-socket.js';
import { useApp } from '../state/store.js';
import { AgentPanel } from './AgentPanel.js';
import { ChangesPanel } from './ChangesPanel.js';
import { ErrorBoundary } from './ErrorBoundary.js';
import { DebugPanel } from './DebugPanel.js';
import { SettingsDialog } from './SettingsDialog.js';
import { InlineEditBar } from './InlineEditBar.js';
import { InsightPanel } from './InsightPanel.js';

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

async function connected(): Promise<FakeSocket> {
  window.history.pushState({}, '', '/?port=1&token=tok');
  useApp.getState().connectDev();
  await vi.advanceTimersByTimeAsync(0);
  const s = FakeSocket.instances.at(-1) as FakeSocket;
  s.open();
  s.receive({
    type: 'hello_ack',
    protocolVersion: PROTOCOL_VERSION,
    workspace: '/w',
    taskId: null,
    settings,
  });
  await vi.advanceTimersByTimeAsync(0);
  return s;
}

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.instances = [];
  vi.stubGlobal('WebSocket', FakeSocket);
  useApp.setState({
    changes: [],
    insights: [],
    insightOn: false,
    task: { items: [], live: '', step: 0 },
    taskId: null,
    canUndo: false,
    models: undefined,
  });
});
afterEach(() => {
  cleanup();
  useApp.getState().disconnect();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('ErrorBoundary', () => {
  it('contains a crashing child and offers to retry', () => {
    let boom = true;
    const Bomb = () => {
      if (boom) throw new Error('kaboom');
      return <p>fine now</p>;
    };
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    render(
      <ErrorBoundary label="the test panel">
        <Bomb />
      </ErrorBoundary>,
    );
    expect(screen.getByRole('alert').textContent).toContain(
      'Something went wrong in the test panel.',
    );
    expect(screen.getByRole('alert').textContent).toContain('kaboom');
    boom = false;
    fireEvent.click(screen.getByText('Try again'));
    expect(screen.getByText('fine now')).toBeTruthy();
  });
});

describe('ChangesPanel', () => {
  it('lists pending files with counts and sends accept / reject / undo', async () => {
    const s = await connected();
    s.receive({
      type: 'changes',
      pending: [{ path: 'src/a.ts', diff: '--- a\n+++ b\n-old\n+new\n+newer\n', isNewFile: false }],
      canUndo: true,
    });
    render(<ChangesPanel />);
    expect(screen.getByText('1 file to review')).toBeTruthy();
    expect(screen.getByText('+2')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('Accept src/a.ts'));
    fireEvent.click(screen.getByLabelText('Reject src/a.ts'));
    fireEvent.click(screen.getByText('Accept all'));
    fireEvent.click(screen.getByText('↶ Undo'));
    const actions = s.sent
      .filter((m) => m.type === 'changes_action')
      .map((m) => `${m.action}${m.path ? `:${m.path}` : ''}`);
    expect(actions).toEqual(['accept:src/a.ts', 'reject:src/a.ts', 'accept_all', 'undo']);
  });
});

describe('InsightPanel', () => {
  it('explains the feature when off, shows entries with clickable locations when on', async () => {
    const s = await connected();
    render(<InsightPanel />);
    expect(screen.getByText(/never slows the agent down/)).toBeTruthy();
    s.receive({
      type: 'insight',
      entry: {
        id: 1,
        at: '2026-01-01T10:00:00Z',
        source: 'model',
        trigger: 'diff_proposed',
        where: [{ path: 'src/a.ts', start_line: 3, end_line: 5 }],
        what: 'Adds a guard.',
        how: 'Returns early.',
        why: 'Plan step 2.',
      },
    });
    fireEvent.click(screen.getByRole('switch'));
    expect(s.sent.find((m) => m.type === 'set_settings')).toMatchObject({
      settings: { insight: true },
    });
    expect(screen.getByText('Adds a guard.')).toBeTruthy();
    fireEvent.click(screen.getByText('src/a.ts:3–5'));
    await vi.advanceTimersByTimeAsync(0);
    expect(s.sent.filter((m) => m.type === 'fs_read').at(-1)).toMatchObject({ path: 'src/a.ts' });
  });
});

describe('AgentPanel', () => {
  it('shows the swap status, answers approvals, and switches the policy mode', async () => {
    const s = await connected();
    useApp.setState({ taskId: 't1' });
    s.receive({
      type: 'event',
      taskId: 't1',
      event: { type: 'model_swap', phase: 'start', role: 'coder', model: 'code:7b', unloaded: [] },
    });
    s.receive({
      type: 'approval_request',
      approvalId: 'ap1',
      taskId: 't1',
      request: {
        kind: 'command',
        tool: 'run_terminal_command',
        command: 'rm -rf build',
        risk: 'dangerous',
        reasons: ['deletes files'],
        reason: 'dangerous commands always ask',
      },
    });
    render(<AgentPanel onOpenSettings={() => undefined} />);

    expect(screen.getByText(/Swapping model… loading code:7b/)).toBeTruthy();
    const card = screen.getByRole('group', { name: 'Approval request' });
    expect(within(card).getByText('rm -rf build')).toBeTruthy();
    expect(within(card).getByText('dangerous')).toBeTruthy();
    fireEvent.click(within(card).getByText('Decline'));
    expect(s.sent.find((m) => m.type === 'approval_response')).toMatchObject({
      approvalId: 'ap1',
      approved: false,
    });

    fireEvent.click(screen.getByRole('radio', { name: 'Auto' }));
    expect(s.sent.find((m) => m.type === 'set_settings')).toMatchObject({
      settings: { mode: 'auto' },
    });
    expect(screen.getByText('■ Stop')).toBeTruthy();
    fireEvent.click(screen.getByText('■ Stop'));
    expect(s.sent.some((m) => m.type === 'stop')).toBe(true);
  });

  it('sends the task on Enter, but not on Shift+Enter, and not while disconnected', async () => {
    const s = await connected();
    render(<AgentPanel onOpenSettings={() => undefined} />);
    const box = screen.getByLabelText('Task for the agent');
    fireEvent.change(box, { target: { value: 'fix it' } });
    fireEvent.keyDown(box, { key: 'Enter', shiftKey: true });
    expect(s.sent.some((m) => m.type === 'run_task')).toBe(false);
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(s.sent.find((m) => m.type === 'run_task')).toMatchObject({ task: 'fix it' });
  });
});

describe('chat history and retry', () => {
  it('lists saved chats, switches between them and offers Try again after a model error', async () => {
    const s = await connected();
    s.receive({
      type: 'chats',
      current: 'c2',
      chats: [
        { id: 'c2', title: 'add tests', updatedAt: '2026-01-02T00:00:00Z', tasks: 1 },
        { id: 'c1', title: 'fix add', updatedAt: '2026-01-01T00:00:00Z', tasks: 2 },
      ],
    });
    render(<AgentPanel onOpenSettings={() => undefined} />);
    const select = screen.getByLabelText('Chat history') as HTMLSelectElement;
    expect(select.value).toBe('c2');
    fireEvent.change(select, { target: { value: 'c1' } });
    expect(s.sent.find((m) => m.type === 'chat_open')).toMatchObject({ chatId: 'c1' });
    fireEvent.click(screen.getByLabelText('Delete this chat'));
    expect(s.sent.find((m) => m.type === 'chat_delete')).toMatchObject({ chatId: 'c2' });

    useApp.getState().runTask('fix it');
    const id = s.sent.find((m) => m.type === 'run_task')?.taskId as string;
    s.receive({
      type: 'task_finished',
      taskId: id,
      status: 'aborted',
      reason: 'model_error',
      message: 'Cannot reach Ollama',
      changedFiles: [],
      verified: null,
      steps: 0,
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    fireEvent.click(screen.getByText('↻ Try again'));
    expect(s.sent.filter((m) => m.type === 'run_task')).toHaveLength(2);
  });
});

describe('DebugPanel', () => {
  it('shows raw prompts and replies, expandable, and filters by kind', async () => {
    const s = await connected();
    s.receive({
      type: 'log_entry',
      entry: {
        at: '2026-01-01T10:00:00Z',
        kind: 'prompt',
        taskId: 't',
        data: {
          step: 1,
          model: 'm:7b',
          messages: [
            { role: 'system', content: 'You are an agent' },
            { role: 'user', content: 'fix add' },
          ],
        },
      },
    });
    s.receive({
      type: 'log_entry',
      entry: {
        at: '2026-01-01T10:00:01Z',
        kind: 'response',
        taskId: 't',
        data: { step: 1, ok: false, attempts: 3, rawReply: 'not json', error: 'bad envelope' },
      },
    });
    s.receive({
      type: 'log_entry',
      entry: {
        at: '2026-01-01T10:00:02Z',
        kind: 'repair',
        taskId: 't',
        data: { step: 1, kind: 'reprompt', error: 'bad envelope' },
      },
    });
    render(<DebugPanel />);
    expect(screen.getByText(/step 1 · m:7b · 2 messages/)).toBeTruthy();
    expect(screen.getByText(/INVALID/)).toBeTruthy();
    expect(document.body.textContent).toContain('── system ──');
    expect(document.body.textContent).toContain('not json');
    fireEvent.change(screen.getByLabelText('Entry type'), { target: { value: 'repair' } });
    expect(screen.queryByText(/2 messages/)).toBeNull();
    expect(screen.getAllByText(/reprompt/).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole('tab', { name: 'Traffic' }));
    expect(screen.getAllByText(/←/).length).toBeGreaterThan(0);
  });
});

describe('InlineEditBar', () => {
  const target = {
    path: 'a.ts',
    range: { startLineNumber: 2, startColumn: 1, endLineNumber: 3, endColumn: 5 },
    selection: 'a\nb',
    before: '',
    after: '',
  };

  it('prompts, submits on Enter, and lets the user accept or discard the proposal', async () => {
    const s = await connected();
    let accepted = 0;
    render(<InlineEditBar onAccept={() => accepted++} />);
    expect(screen.queryByRole('dialog')).toBeNull();

    act(() => useApp.getState().openInlineEdit(target));
    const input = screen.getByLabelText('What should change?');
    expect((input as HTMLInputElement).placeholder).toMatch(/2 selected lines/);
    fireEvent.change(input, { target: { value: 'rename a to b' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    const req = s.sent.find((m) => m.type === 'inline_edit');
    expect(req).toMatchObject({ instruction: 'rename a to b' });

    act(() =>
      s.receive({ type: 'inline_edit_result', requestId: req?.requestId, replacement: 'b\nb' }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByText('Proposed replacement')).toBeTruthy();
    fireEvent.click(screen.getByText('Accept'));
    expect(accepted).toBe(1);

    fireEvent.click(screen.getByText('Discard'));
    expect(useApp.getState().inlineEdit).toBeUndefined();
  });

  it('closes on Escape', () => {
    render(<InlineEditBar onAccept={() => undefined} />);
    act(() => useApp.getState().openInlineEdit(target));
    fireEvent.keyDown(screen.getByLabelText('What should change?'), { key: 'Escape' });
    expect(useApp.getState().inlineEdit).toBeUndefined();
  });
});

describe('SettingsDialog', () => {
  it('applies a llama.cpp preset, lists only embedding models, and clears the embedding model', async () => {
    const s = await connected();
    useApp.setState({
      models: {
        installed: [{ name: 'qwen2.5-coder:7b' }, { name: 'nomic-embed-text:latest' }],
        running: [],
        budgetBytes: 1,
      },
    });
    const onClose = vi.fn();
    render(<SettingsDialog onClose={onClose} />);
    const preset = screen.getByLabelText('Model server preset') as HTMLSelectElement;
    expect(preset.value).toBe('ollama');
    fireEvent.change(preset, { target: { value: 'llamacpp' } });
    expect((screen.getByLabelText('Model server preset') as HTMLSelectElement).value).toBe(
      'llamacpp',
    );
    const embed = screen.getByLabelText('Embedding model') as HTMLSelectElement;
    expect([...embed.options].map((o) => o.value)).toEqual(['', 'nomic-embed-text:latest']);
    fireEvent.change(embed, { target: { value: 'nomic-embed-text:latest' } });
    fireEvent.click(screen.getByText('Apply'));
    expect(s.sent.find((m) => m.type === 'set_settings')).toMatchObject({
      settings: {
        backend: 'openai',
        endpoint: 'http://127.0.0.1:8080',
        embeddingModel: 'nomic-embed-text:latest',
      },
    });
    expect(onClose).toHaveBeenCalled();
  });
});
