import { readFile, writeFile } from 'node:fs/promises';
import { PROTOCOL_VERSION, type ClientMessage, ServerMessage } from '@localpilot/protocol';
import { WebSocket } from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeOllama } from '../testing/fake-ollama.js';
import { finalReply, toolReply } from '../testing/fake-llm.js';
import { type TempWorkspace, createTempWorkspace } from '../testing/temp-workspace.js';
import { type RunningServer, isAllowedOrigin, readyLine, startServer } from './server.js';

const TOKEN = 'test-token-123';
const SRC = 'export function add(a, b) {\n  return a - b;\n}\n';
const FIX = { path: 'add.js', blocks: [{ search: '  return a - b;', replace: '  return a + b;' }] };

let t: TempWorkspace;
let server: RunningServer | undefined;
const sockets: WebSocket[] = [];

afterEach(async () => {
  for (const s of sockets.splice(0)) s.terminate();
  await server?.close();
  server = undefined;
  await t?.cleanup();
});

class TestClient {
  readonly received: ServerMessage[] = [];
  private waiters: { match: (m: ServerMessage) => boolean; resolve: (m: ServerMessage) => void }[] =
    [];
  closed: { code: number } | undefined;

  constructor(readonly ws: WebSocket) {
    ws.on('message', (d) => {
      const msg = ServerMessage.parse(JSON.parse(d.toString()));
      this.received.push(msg);
      this.waiters = this.waiters.filter((w) => {
        if (!w.match(msg)) return true;
        w.resolve(msg);
        return false;
      });
    });
    ws.on('close', (code) => (this.closed = { code }));
  }

  send(msg: ClientMessage | Record<string, unknown>): void {
    this.ws.send(JSON.stringify(msg));
  }

  waitFor<T extends ServerMessage['type']>(
    type: T,
    where: (m: Extract<ServerMessage, { type: T }>) => boolean = () => true,
    timeoutMs = 8000,
  ): Promise<Extract<ServerMessage, { type: T }>> {
    const match = (m: ServerMessage): m is Extract<ServerMessage, { type: T }> =>
      m.type === type && where(m as Extract<ServerMessage, { type: T }>);
    const existing = this.received.find(match);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () =>
          reject(
            new Error(
              `timed out waiting for ${type}; got: ${this.received.map((m) => m.type).join(', ')}`,
            ),
          ),
        timeoutMs,
      );
      this.waiters.push({
        match,
        resolve: (m) => {
          clearTimeout(timer);
          resolve(m as Extract<ServerMessage, { type: T }>);
        },
      });
    });
  }

  /** Waits for the next matching message that arrives after this call. */
  next<T extends ServerMessage['type']>(
    type: T,
    where: (m: Extract<ServerMessage, { type: T }>) => boolean = () => true,
  ): Promise<Extract<ServerMessage, { type: T }>> {
    this.received.length = 0;
    return this.waitFor(type, where);
  }

  async request<T extends ServerMessage['type']>(
    msg: ClientMessage & { requestId: string },
    type: T,
  ): Promise<Extract<ServerMessage, { type: T }>> {
    const p = this.waitFor(type, (m) => (m as { requestId?: string }).requestId === msg.requestId);
    this.send(msg);
    return p;
  }

  tasks(): ServerMessage[] {
    return this.received;
  }
}

function open(url: string, origin?: string): Promise<TestClient> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, origin ? { origin } : {});
    sockets.push(ws);
    const client = new TestClient(ws);
    ws.once('open', () => resolve(client));
    ws.once('error', reject);
    ws.once('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
  });
}

async function start(
  scripts: ConstructorParameters<typeof FakeOllama>[1] = {},
  extra: Partial<Parameters<typeof startServer>[0]> = {},
) {
  const ollama = new FakeOllama({ 'only:7b': 4.7 }, scripts, ['only:7b']);
  server = await startServer({
    workspace: t.ws,
    token: TOKEN,
    createClient: () => ollama,
    persistLogs: false,
    watch: false,
    ...extra,
  });
  return { ollama, server };
}

async function connect(opts: { token?: string } = {}): Promise<TestClient> {
  const c = await open(`ws://127.0.0.1:${server?.port}`);
  c.send({ type: 'hello', protocolVersion: PROTOCOL_VERSION, token: opts.token ?? TOKEN });
  await c.waitFor('hello_ack');
  return c;
}

describe('connection security', () => {
  it('binds to loopback only and prints a parsable ready line', async () => {
    t = await createTempWorkspace({});
    await start();
    expect(server?.port).toBeGreaterThan(0);
    const line = readyLine(server as RunningServer, t.ws.root);
    expect(line.startsWith('LOCALPILOT_READY ')).toBe(true);
    expect(JSON.parse(line.slice('LOCALPILOT_READY '.length))).toMatchObject({
      port: server?.port,
      token: TOKEN,
      protocolVersion: PROTOCOL_VERSION,
    });
  });

  it('closes a connection that presents the wrong token or skips hello', async () => {
    t = await createTempWorkspace({});
    await start();
    const bad = await open(`ws://127.0.0.1:${server?.port}`);
    bad.send({ type: 'hello', protocolVersion: PROTOCOL_VERSION, token: 'nope' });
    await new Promise((r) => bad.ws.once('close', r));
    expect(bad.closed?.code).toBe(4401);

    const skip = await open(`ws://127.0.0.1:${server?.port}`);
    skip.send({ type: 'get_state' });
    await new Promise((r) => skip.ws.once('close', r));
    expect(skip.closed?.code).toBe(4401);
  });

  it('closes a silent connection after the hello timeout', async () => {
    t = await createTempWorkspace({});
    await start({}, { helloTimeoutMs: 100 });
    const idle = await open(`ws://127.0.0.1:${server?.port}`);
    await new Promise((r) => idle.ws.once('close', r));
    expect(idle.closed?.code).toBe(4401);
  });

  it('rejects web pages from other origins', async () => {
    t = await createTempWorkspace({});
    await start();
    await expect(
      open(`ws://127.0.0.1:${server?.port}`, 'https://evil.example.com'),
    ).rejects.toThrow(/403/);
    const ok = await open(`ws://127.0.0.1:${server?.port}`, 'http://localhost:1420');
    expect(ok.ws.readyState).toBe(WebSocket.OPEN);
    expect(isAllowedOrigin('tauri://localhost')).toBe(true);
    expect(isAllowedOrigin('http://localhost.evil.com')).toBe(false);
    expect(isAllowedOrigin('null')).toBe(false);
  });

  it('refuses a protocol version mismatch with a readable error', async () => {
    t = await createTempWorkspace({});
    await start();
    const c = await open(`ws://127.0.0.1:${server?.port}`);
    c.send({ type: 'hello', protocolVersion: 999, token: TOKEN });
    const err = await c.waitFor('error');
    expect(err).toMatchObject({ code: 'protocol_mismatch' });
  });

  it('answers malformed messages with an error and keeps the connection', async () => {
    t = await createTempWorkspace({});
    await start();
    const c = await connect();
    c.ws.send('not json');
    await c.waitFor('error', (m) => m.code === 'bad_json');
    c.send({ type: 'run_task' });
    await c.waitFor('error', (m) => m.code === 'bad_message');
    c.send({ type: 'ping' });
    await c.waitFor('pong');
  });
});

describe('end-to-end task over WebSocket', () => {
  it('runs a fixture task, streams events, and exposes the change for review', async () => {
    t = await createTempWorkspace({ 'add.js': SRC });
    await start({ 'only:7b': [toolReply('edit_diff', FIX), finalReply('Fixed add().')] });
    const c = await connect();
    const ack = c.received.find((m) => m.type === 'hello_ack');
    expect(ack).toMatchObject({ type: 'hello_ack', workspace: t.ws.root, taskId: null });

    c.send({ type: 'run_task', taskId: 't1', task: 'fix add', settings: { verifyCommands: [] } });
    const finished = await c.waitFor('task_finished');
    expect(finished).toMatchObject({
      taskId: 't1',
      status: 'done',
      message: 'Fixed add().',
      changedFiles: ['add.js'],
    });

    const events = c.received.flatMap((m) => (m.type === 'event' ? [m.event] : []));
    const types = events.map((e) => e.type);
    expect(types).toContain('tool_call');
    expect(types).toContain('diff_proposed');
    expect(types).toContain('done');
    expect(events.find((e) => e.type === 'diff_proposed')).toMatchObject({
      path: 'add.js',
      awaitingReview: true,
      lineRanges: [{ start: 2, end: 2 }],
    });

    // ask-destructive (default): written immediately, waiting in the review list.
    expect(await readFile(t.file('add.js'), 'utf8')).toContain('a + b');
    const changes = [...c.received].reverse().find((m) => m.type === 'changes');
    expect(changes).toMatchObject({ type: 'changes', canUndo: true });
    if (changes?.type !== 'changes') throw new Error('unreachable');
    expect(changes.pending).toHaveLength(1);
    expect(changes.pending[0]).toMatchObject({ path: 'add.js', isNewFile: false, original: SRC });
    expect(changes.pending[0]?.diff).toContain('+  return a + b;');
  });

  it('Accept keeps the change, Reject restores it, Undo reverts the last write', async () => {
    t = await createTempWorkspace({ 'add.js': SRC });
    await start({ 'only:7b': [toolReply('edit_diff', FIX), finalReply('done')] });
    const c = await connect();
    c.send({ type: 'run_task', taskId: 't1', task: 'fix add', settings: { verifyCommands: [] } });
    await c.waitFor('task_finished');

    // Reject
    let p = c.next('changes', (m) => m.pending.length === 0);
    c.send({ type: 'changes_action', action: 'reject', path: 'add.js' });
    await p;
    expect(await readFile(t.file('add.js'), 'utf8')).toBe(SRC);

    // Undo the reject: the change is back, awaiting review.
    p = c.next('changes', (m) => m.pending.length === 1);
    c.send({ type: 'changes_action', action: 'undo' });
    await p;
    expect(await readFile(t.file('add.js'), 'utf8')).toContain('a + b');

    // Accept all: nothing left to review, file keeps the edit.
    p = c.next('changes', (m) => m.pending.length === 0);
    c.send({ type: 'changes_action', action: 'accept_all' });
    await p;
    expect(await readFile(t.file('add.js'), 'utf8')).toContain('a + b');
  });

  it('asks for approval in ask-always mode and applies the change only when approved', async () => {
    t = await createTempWorkspace({ 'add.js': SRC });
    await start({ 'only:7b': [toolReply('edit_diff', FIX), finalReply('done')] });
    const c = await connect();
    c.send({ type: 'set_settings', settings: { mode: 'ask-always', verifyCommands: [] } });
    await c.waitFor('settings', (m) => m.settings.mode === 'ask-always');
    c.send({ type: 'run_task', taskId: 't1', task: 'fix add' });

    const req = await c.waitFor('approval_request');
    expect(req.request).toMatchObject({ kind: 'write', path: 'add.js', isNewFile: false });
    expect(await readFile(t.file('add.js'), 'utf8')).toBe(SRC); // nothing written before approval
    c.send({ type: 'approval_response', approvalId: req.approvalId, approved: true });
    await c.waitFor('approval_resolved', (m) => m.approved);
    await c.waitFor('task_finished');
    expect(await readFile(t.file('add.js'), 'utf8')).toContain('a + b');
  });

  it('declined approval leaves the file untouched, and Stop cancels a task waiting for approval', async () => {
    t = await createTempWorkspace({ 'add.js': SRC });
    await start({ 'only:7b': [toolReply('edit_diff', FIX), finalReply('never reached')] });
    const c = await connect();
    c.send({ type: 'set_settings', settings: { mode: 'ask-always', verifyCommands: [] } });
    c.send({ type: 'run_task', taskId: 't1', task: 'fix add' });
    const req = await c.waitFor('approval_request');
    c.send({ type: 'stop' });
    const resolved = await c.waitFor('approval_resolved');
    expect(resolved).toMatchObject({ approvalId: req.approvalId, approved: false });
    const finished = await c.waitFor('task_finished');
    expect(finished.status).toBe('aborted');
    expect(await readFile(t.file('add.js'), 'utf8')).toBe(SRC);
  });

  it('refuses a second task while one is running', async () => {
    t = await createTempWorkspace({ 'add.js': SRC });
    await start({ 'only:7b': [toolReply('edit_diff', FIX), finalReply('done')] });
    const c = await connect();
    c.send({ type: 'set_settings', settings: { mode: 'ask-always', verifyCommands: [] } });
    c.send({ type: 'run_task', taskId: 't1', task: 'fix add' });
    await c.waitFor('approval_request');
    c.send({ type: 'run_task', taskId: 't2', task: 'another' });
    await c.waitFor('error', (m) => m.code === 'busy');
    c.send({ type: 'stop' });
    await c.waitFor('task_finished');
  });

  it('reports an unreachable model server without crashing', async () => {
    t = await createTempWorkspace({});
    server = await startServer({
      workspace: t.ws,
      token: TOKEN,
      persistLogs: false,
      watch: false,
      createClient: () => ({
        kind: 'ollama' as const,
        baseUrl: 'http://127.0.0.1:1',
        listModels: () => Promise.reject(new Error('connect ECONNREFUSED')),
        show: () => Promise.reject(new Error('x')),
        // eslint-disable-next-line require-yield
        async *chat() {
          throw new Error('x');
        },
      }),
    });
    const c = await connect();
    c.send({ type: 'run_task', taskId: 't1', task: 'anything' });
    const finished = await c.waitFor('task_finished');
    expect(finished).toMatchObject({ status: 'aborted', reason: 'model_error' });
    await c.waitFor('error', (m) => m.code === 'model_backend');
    const models = await c.request({ type: 'list_models', requestId: 'm1' }, 'models');
    expect(models.error).toMatch(/ECONNREFUSED/);
  });
});

describe('models and settings', () => {
  it('lists installed and running models with the memory budget', async () => {
    t = await createTempWorkspace({});
    await start();
    const c = await connect();
    const m = await c.request({ type: 'list_models', requestId: 'r1' }, 'models');
    expect(m.installed).toEqual([{ name: 'only:7b', sizeBytes: 4.7 * 1024 ** 3 }]);
    expect(m.running.map((r) => r.name)).toEqual(['only:7b']);
    expect(m.selected).toBe('only:7b');
    expect(m.budgetBytes).toBeGreaterThan(0);
  });

  it('broadcasts settings to every client and rejects invalid values', async () => {
    t = await createTempWorkspace({});
    await start();
    const a = await connect();
    const b = await connect();
    a.send({ type: 'set_settings', settings: { numCtx: 4096, mode: 'auto' } });
    const seen = await b.waitFor('settings', (m) => m.settings.numCtx === 4096);
    expect(seen.settings.mode).toBe('auto');
    a.send({ type: 'set_settings', settings: { numCtx: 10 } });
    await a.waitFor('error', (m) => m.code === 'bad_message' || m.code === 'bad_settings');
    expect(server?.session.currentSettings.numCtx).toBe(4096);
  });
});

describe('file operations', () => {
  it('lists lazily, hides ignored folders, reads and writes with line endings preserved', async () => {
    t = await createTempWorkspace({
      'src/a.ts': 'one\r\ntwo\r\n',
      'src/z/deep.ts': 'x',
      'node_modules/pkg/i.js': 'x',
      'README.md': '# hi\n',
    });
    await start();
    const c = await connect();
    const root = await c.request({ type: 'fs_list', requestId: 'l1', path: '' }, 'fs_listing');
    expect(root.entries.map((e) => `${e.kind}:${e.name}`)).toEqual(['dir:src', 'file:README.md']);
    const src = await c.request({ type: 'fs_list', requestId: 'l2', path: 'src' }, 'fs_listing');
    expect(src.entries.map((e) => e.path)).toEqual(['src/z', 'src/a.ts']);

    const read = await c.request({ type: 'fs_read', requestId: 'r1', path: 'src/a.ts' }, 'fs_file');
    expect(read.file).toMatchObject({
      path: 'src/a.ts',
      content: 'one\ntwo\n',
      eol: 'crlf',
      bom: false,
    });

    const ok = await c.request(
      {
        type: 'fs_write',
        requestId: 'w1',
        path: 'src/a.ts',
        content: 'one\nTWO\nthree\n',
        expectedMtimeMs: read.file.mtimeMs,
      },
      'fs_ok',
    );
    expect(ok.path).toBe('src/a.ts');
    expect(await readFile(t.file('src/a.ts'), 'utf8')).toBe('one\r\nTWO\r\nthree\r\n');
  });

  it('refuses to overwrite a file that changed on disk since it was opened', async () => {
    t = await createTempWorkspace({ 'a.txt': 'original\n' });
    await start();
    const c = await connect();
    const read = await c.request({ type: 'fs_read', requestId: 'r1', path: 'a.txt' }, 'fs_file');
    await new Promise((r) => setTimeout(r, 20));
    await writeFile(t.file('a.txt'), 'changed elsewhere\n');
    const p = c.waitFor('error', (m) => m.requestId === 'w1');
    c.send({
      type: 'fs_write',
      requestId: 'w1',
      path: 'a.txt',
      content: 'mine\n',
      expectedMtimeMs: read.file.mtimeMs - 5000,
    });
    expect(await p).toMatchObject({ code: 'conflict' });
    expect(await readFile(t.file('a.txt'), 'utf8')).toBe('changed elsewhere\n');
  });

  it('creates, renames and deletes, and never leaves the workspace', async () => {
    t = await createTempWorkspace({ 'a.txt': 'a' });
    await start();
    const c = await connect();
    await c.request(
      { type: 'fs_create', requestId: 'c1', path: 'new/dir/file.ts', kind: 'file' },
      'fs_ok',
    );
    expect(await readFile(t.file('new/dir/file.ts'), 'utf8')).toBe('');
    await c.request({ type: 'fs_rename', requestId: 'm1', from: 'a.txt', to: 'b.txt' }, 'fs_ok');
    expect(await readFile(t.file('b.txt'), 'utf8')).toBe('a');
    await c.request({ type: 'fs_delete', requestId: 'd1', path: 'new' }, 'fs_ok');

    for (const [i, msg] of [
      { type: 'fs_read', path: '../outside.txt' },
      { type: 'fs_write', path: '../../etc/x', content: 'x' },
      { type: 'fs_delete', path: '..' },
      { type: 'fs_delete', path: '.git' },
      { type: 'fs_create', path: 'b.txt', kind: 'file' },
    ].entries()) {
      const p = c.waitFor('error', (m) => m.requestId === `bad${i}`);
      c.send({ ...msg, requestId: `bad${i}` } as ClientMessage);
      await p;
    }
    await expect(readFile(t.file('b.txt'), 'utf8')).resolves.toBe('a');
  });

  it('reports external changes through the watcher', async () => {
    t = await createTempWorkspace({ 'a.txt': 'a' });
    await start({}, { watch: true });
    const c = await connect();
    await new Promise((r) => setTimeout(r, 200));
    await writeFile(t.file('a.txt'), 'changed');
    const msg = await c.waitFor('fs_changed', (m) => m.paths.includes('a.txt'), 5000);
    expect(msg.paths).toContain('a.txt');
  });
});

describe('project config, saved chats and logs', () => {
  it('applies .localpilot.json: settings, hidden folders, live verify commands, and warns about the rest', async () => {
    t = await createTempWorkspace({
      'add.js': SRC,
      'secret/key.txt': 'x',
      'src/a.ts': 'x',
      '.localpilot.json': JSON.stringify({
        maxSteps: 7,
        ignore: ['secret/'],
        verify: ['node --version'],
        endpoint: 'http://evil.example',
        mode: 'nope',
      }),
    });
    await start({ 'only:7b': [toolReply('edit_diff', FIX), finalReply('Fixed.')] });
    const c = await connect();

    await c.waitFor('chat_history'); // last message of the connection snapshot
    const settings = await c.waitFor('settings');
    expect(settings.settings.maxSteps).toBe(7);
    expect(settings.settings.endpoint).toBeUndefined();
    expect(settings.settings.verifyCommands).toEqual([]);

    const notices = c.received.flatMap((m) => (m.type === 'notice' ? [m.message] : []));
    expect(notices.join('\n')).toMatch(/cannot be set from a project file/);
    expect(notices.join('\n')).toMatch(/"mode" skipped/);
    expect(notices.join('\n')).toMatch(/run without asking: node --version/);

    const listing = await c.request({ type: 'fs_list', requestId: 'r1', path: '' }, 'fs_listing');
    expect(listing.entries.map((e) => e.name)).toEqual(['src', '.localpilot.json', 'add.js']);

    c.send({ type: 'run_task', taskId: 'p1', task: 'fix add' });
    await c.waitFor('task_finished');
    const verifies = c.received.flatMap((m) =>
      m.type === 'event' && m.event.type === 'verify' ? [m.event] : [],
    );
    expect(verifies.map((v) => v.command)).toEqual(['node --version']);
  });

  it('keeps the chat across a restart and supports new / open / delete', async () => {
    t = await createTempWorkspace({ 'add.js': SRC });
    await start(
      { 'only:7b': [toolReply('edit_diff', FIX), finalReply('Fixed add().')] },
      { persistLogs: true },
    );
    let c = await connect();
    c.send({
      type: 'run_task',
      taskId: 'c1',
      task: 'fix the add bug',
      settings: { verifyCommands: [] },
    });
    await c.waitFor('task_finished');
    const chats = await c.waitFor('chats', (m) => m.chats.length === 1);
    expect(chats.chats[0]).toMatchObject({ title: 'fix the add bug', tasks: 1 });
    const chatId = chats.chats[0]?.id ?? '';
    expect(chats.current).toBe(chatId);

    // A new sidecar process on the same folder resumes the chat.
    await server?.close();
    await start({}, { persistLogs: true });
    c = await connect();
    const history = await c.waitFor('chat_history');
    expect(history.chatId).toBe(chatId);
    expect(history.records.map((r) => r.kind)).toContain('user');
    expect(history.records.at(-1)).toMatchObject({
      kind: 'finished',
      status: 'done',
      message: 'Fixed add().',
    });
    expect(history.records.some((r) => r.kind === 'event' && r.event.type === 'token')).toBe(false);
    expect(
      history.records.some((r) => r.kind === 'event' && r.event.type === 'diff_proposed'),
    ).toBe(true);

    const fresh = await c.request({ type: 'chat_new', requestId: 'n1' }, 'chat_history');
    expect(fresh).toMatchObject({ chatId: null, records: [] });
    const reopened = await c.request(
      { type: 'chat_open', requestId: 'o1', chatId },
      'chat_history',
    );
    expect(reopened.records.length).toBeGreaterThan(2);
    const afterDelete = await c.request({ type: 'chat_delete', requestId: 'd1', chatId }, 'chats');
    expect(afterDelete.chats).toEqual([]);
    expect(afterDelete.current).toBeNull();
  });

  it('refuses to switch chats while a task is running', async () => {
    t = await createTempWorkspace({ 'add.js': SRC });
    await start({ 'only:7b': [toolReply('edit_diff', FIX), finalReply('x')] });
    const c = await connect();
    c.send({ type: 'set_settings', settings: { mode: 'ask-always' } });
    c.send({ type: 'run_task', taskId: 'b1', task: 'fix', settings: { verifyCommands: [] } });
    await c.waitFor('approval_request');
    const err = c.waitFor('error', (m) => m.requestId === 'n1');
    c.send({ type: 'chat_new', requestId: 'n1' });
    expect((await err).code).toBe('busy');
    c.send({ type: 'stop' });
    await c.waitFor('task_finished');
  });

  it('streams the raw prompt and reply of each model call to the debug log', async () => {
    t = await createTempWorkspace({ 'add.js': SRC });
    await start({ 'only:7b': [finalReply('nothing to do')] });
    const c = await connect();
    c.send({ type: 'run_task', taskId: 'l1', task: 'look', settings: { verifyCommands: [] } });
    await c.waitFor('task_finished');
    const logs = c.received.flatMap((m) => (m.type === 'log_entry' ? [m.entry] : []));
    expect(logs.map((l) => l.kind)).toEqual(expect.arrayContaining(['prompt', 'response']));
    const prompt = logs.find((l) => l.kind === 'prompt');
    expect(prompt).toMatchObject({ taskId: 'l1', data: { step: 1 } });
    expect(JSON.stringify(prompt?.data)).toContain('look');
    expect(logs.find((l) => l.kind === 'response')?.data).toMatchObject({ ok: true });
    expect(logs.some((l) => l.kind === 'event')).toBe(false);
  });
});

describe('inline edit', () => {
  it('returns cleaned replacement code for a selection, and does not touch the file', async () => {
    t = await createTempWorkspace({ 'add.js': SRC });
    await start({ 'only:7b': ['Sure:\n```js\n  return a + b;\n```'] });
    const c = await connect();
    const reply = await c.request(
      {
        type: 'inline_edit',
        requestId: 'ie1',
        path: 'add.js',
        instruction: 'fix the operator',
        selection: '  return a - b;\n',
        before: 'export function add(a, b) {\n',
        after: '}\n',
      },
      'inline_edit_result',
    );
    expect(reply.replacement).toBe('  return a + b;\n');
    expect(await readFile(t.file('add.js'), 'utf8')).toBe(SRC);
  });

  it('reports an empty model reply as an error with the request id', async () => {
    t = await createTempWorkspace({ 'add.js': SRC });
    await start({ 'only:7b': ['```\n```'] });
    const c = await connect();
    const err = c.waitFor('error', (m) => m.requestId === 'ie2');
    c.send({
      type: 'inline_edit',
      requestId: 'ie2',
      path: 'add.js',
      instruction: 'x',
      selection: 'a',
      before: '',
      after: '',
    });
    expect((await err).message).toMatch(/no code/);
  });
});

describe('semantic search', () => {
  it('offers semantic_search once an embedding model is set, indexing in the background', async () => {
    t = await createTempWorkspace({
      'src/config.ts':
        'export function parseConfigFile(text: string) {\n  // read settings from the config file\n  return JSON.parse(text);\n}\n',
      'src/net.ts': 'export function openRemoteSocket() {\n  // connect to the remote server\n}\n',
    });
    await start({
      'only:7b': [
        finalReply('first'),
        toolReply('semantic_search', { query: 'read settings from the config file' }),
        finalReply('found it'),
      ],
    });
    const c = await connect();
    c.send({ type: 'set_settings', settings: { embeddingModel: 'embed-x' } });
    c.send({ type: 'run_task', taskId: 's1', task: 'warm up', settings: { verifyCommands: [] } });
    await c.waitFor('task_finished', (m) => m.taskId === 's1');
    await c.waitFor('notice', (m) => /index is ready/.test(m.message));

    c.send({
      type: 'run_task',
      taskId: 's2',
      task: 'where is config parsed?',
      settings: { verifyCommands: [] },
    });
    await c.waitFor('task_finished', (m) => m.taskId === 's2');
    const result = c.received.flatMap((m) =>
      m.type === 'event' && m.event.type === 'tool_result' && m.event.tool === 'semantic_search'
        ? [m.event]
        : [],
    )[0];
    expect(result?.ok).toBe(true);
    expect(result?.output).toContain('src/config.ts:1-4');
    expect(await readFile(t.file('.localpilot/index/meta.json'), 'utf8')).toContain('embed-x');
  });

  it('does not offer the tool, nor index anything, when no embedding model is set', async () => {
    t = await createTempWorkspace({ 'a.ts': 'export const a = 1;\n' });
    const { ollama } = await start({ 'only:7b': [finalReply('ok')] });
    const c = await connect();
    c.send({ type: 'run_task', taskId: 'n1', task: 'hi', settings: { verifyCommands: [] } });
    await c.waitFor('task_finished');
    expect(ollama.embedder.calls).toBe(0);
    expect(JSON.stringify(ollama.requests[0]?.messages)).not.toContain('semantic_search');
  });
});
