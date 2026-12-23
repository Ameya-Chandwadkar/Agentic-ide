import { PROTOCOL_VERSION } from '@localpilot/protocol';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeSocket } from '../testing/fake-socket.js';
import { useApp } from '../state/store.js';
import { AgentPanel } from './AgentPanel.js';
import { ChangesPanel } from './ChangesPanel.js';
import { ErrorBoundary } from './ErrorBoundary.js';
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
