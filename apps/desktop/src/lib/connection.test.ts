import { PROTOCOL_VERSION, type ServerMessage } from '@localpilot/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeSocket } from '../testing/fake-socket.js';
import { AgentConnection, type ConnectionStatus } from './connection.js';

const ack = {
  type: 'hello_ack',
  protocolVersion: PROTOCOL_VERSION,
  workspace: '/w',
  taskId: null,
  settings: {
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
  },
};

function setup(
  resolve: () => Promise<{ url: string; token: string } | null> = () =>
    Promise.resolve({ url: 'ws://127.0.0.1:1', token: 'tok' }),
) {
  const messages: ServerMessage[] = [];
  const statuses: ConnectionStatus[] = [];
  const conn = new AgentConnection({
    resolve,
    onMessage: (m) => messages.push(m),
    onStatus: (s) => statuses.push(s),
    WebSocketImpl: FakeSocket as unknown as typeof WebSocket,
    heartbeatMs: 1000,
    requestTimeoutMs: 500,
  });
  return { conn, messages, statuses };
}

const sock = () => FakeSocket.instances.at(-1) as FakeSocket;
const flush = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.instances = [];
});
afterEach(() => vi.useRealTimers());

describe('AgentConnection', () => {
  it('sends hello with the token and reports connected after hello_ack', async () => {
    const { conn, statuses } = setup();
    conn.start();
    await flush();
    sock().open();
    expect(sock().sent[0]).toMatchObject({
      type: 'hello',
      token: 'tok',
      protocolVersion: PROTOCOL_VERSION,
    });
    expect(conn.send({ type: 'ping' })).toBe(false); // not authenticated yet
    sock().receive(ack);
    expect(statuses.at(-1)).toBe('connected');
    expect(conn.send({ type: 'ping' })).toBe(true);
    conn.stop();
  });

  it('matches replies to requests by id and rejects on error replies', async () => {
    const { conn } = setup();
    conn.start();
    await flush();
    sock().open();
    sock().receive(ack);
    const ok = conn.request({ type: 'fs_list', path: '' });
    const bad = conn.request({ type: 'fs_read', path: 'x' });
    const [listReq, readReq] = sock().sent.slice(1) as { requestId: string }[];
    sock().receive({
      type: 'error',
      requestId: readReq?.requestId,
      code: 'not_found',
      message: 'nope',
    });
    sock().receive({ type: 'fs_listing', requestId: listReq?.requestId, path: '.', entries: [] });
    await expect(ok).resolves.toMatchObject({ type: 'fs_listing' });
    await expect(bad).rejects.toThrow('nope');
    conn.stop();
  });

  it('times out unanswered requests and fails them when the socket drops', async () => {
    const { conn } = setup();
    conn.start();
    await flush();
    sock().open();
    sock().receive(ack);
    const slow = conn.request({ type: 'fs_list', path: '' });
    const caught = slow.catch((e: Error) => e.message);
    await vi.advanceTimersByTimeAsync(600);
    expect(await caught).toMatch(/No reply/);

    const lost = conn.request({ type: 'fs_list', path: 'x' }).catch((e: Error) => e.message);
    sock().drop();
    expect(await lost).toMatch(/lost/);
    conn.stop();
  });

  it('reconnects with a fresh endpoint after a drop (restarted sidecar, new port)', async () => {
    let port = 1;
    const { conn, statuses } = setup(() =>
      Promise.resolve({ url: `ws://127.0.0.1:${port}`, token: `t${port}` }),
    );
    conn.start();
    await flush();
    sock().open();
    sock().receive(ack);
    port = 2;
    sock().drop();
    expect(statuses.at(-1)).toBe('reconnecting');
    await vi.advanceTimersByTimeAsync(2000);
    expect(sock().url).toBe('ws://127.0.0.1:2');
    sock().open();
    expect(sock().sent[0]).toMatchObject({ token: 't2' });
    sock().receive(ack);
    expect(statuses.at(-1)).toBe('connected');
    conn.stop();
  });

  it('keeps retrying while no endpoint is available yet', async () => {
    let ready = false;
    const { conn, statuses } = setup(() =>
      Promise.resolve(ready ? { url: 'ws://127.0.0.1:9', token: 't' } : null),
    );
    conn.start();
    await vi.advanceTimersByTimeAsync(1500);
    expect(FakeSocket.instances).toHaveLength(0);
    expect(statuses.at(-1)).toBe('reconnecting');
    ready = true;
    await vi.advanceTimersByTimeAsync(6000);
    expect(FakeSocket.instances).toHaveLength(1);
    conn.stop();
  });

  it('gives up on a protocol version mismatch instead of looping', async () => {
    const { conn, statuses } = setup();
    conn.start();
    await flush();
    sock().open();
    sock().drop(4426);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(statuses.at(-1)).toBe('failed');
    expect(FakeSocket.instances).toHaveLength(1);
    conn.stop();
  });

  it('drops unrecognised messages without crashing', async () => {
    const { conn, messages } = setup();
    conn.start();
    await flush();
    sock().open();
    sock().receive(ack);
    sock().receive({ type: 'from_the_future' });
    sock().onmessage?.({ data: 'not json' });
    sock().receive({ type: 'pong' });
    expect(messages.map((m) => m.type)).toEqual(['hello_ack', 'pong']);
    conn.stop();
  });

  it('pings periodically and closes a silent connection', async () => {
    const { conn } = setup();
    conn.start();
    await flush();
    sock().open();
    sock().receive(ack);
    const first = sock();
    await vi.advanceTimersByTimeAsync(1000);
    expect(first.sent.some((m) => m.type === 'ping')).toBe(true);
    await vi.advanceTimersByTimeAsync(4000);
    expect(first.closedWith).toBe(4000);
    conn.stop();
  });
});
