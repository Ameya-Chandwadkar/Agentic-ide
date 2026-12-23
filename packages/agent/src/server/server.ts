import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import {
  ClientMessage,
  PROTOCOL_VERSION,
  READY_PREFIX,
  type ReadyInfo,
  type ServerMessage,
} from '@localpilot/protocol';
import { type RawData, WebSocket, WebSocketServer } from 'ws';
import type { Workspace } from '../workspace/workspace.js';
import { FsError, FsService } from './fs-service.js';
import { AgentSession, type SessionOptions } from './session.js';
import { watchWorkspace } from './watcher.js';

export interface ServerOptions extends Pick<
  SessionOptions,
  'initialSettings' | 'createClient' | 'persistLogs'
> {
  workspace: Workspace;
  /** 0 = pick a free port. */
  port?: number;
  /** Shared secret the UI must present. Generated when omitted. */
  token?: string;
  /** Seconds a new connection has to authenticate. Default 5. */
  helloTimeoutMs?: number;
  heartbeatMs?: number;
  /** Watch the workspace and push `fs_changed`. Default true. */
  watch?: boolean;
}

export interface RunningServer {
  readonly port: number;
  readonly token: string;
  readonly session: AgentSession;
  close(): Promise<void>;
}

/** Origins allowed to connect: the Tauri webview and local dev servers. Anything else is a web page trying to reach the agent. */
export function isAllowedOrigin(origin: string | undefined): boolean {
  if (origin === undefined || origin === '') return true; // non-browser clients (CLI, tests)
  if (origin === 'tauri://localhost') return true;
  try {
    const u = new URL(origin);
    return (
      u.hostname === 'localhost' ||
      u.hostname === '127.0.0.1' ||
      u.hostname === '[::1]' ||
      u.hostname === 'tauri.localhost'
    );
  } catch {
    return false;
  }
}

function tokensMatch(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

const FS_OPS = new Set(['fs_list', 'fs_read', 'fs_write', 'fs_create', 'fs_rename', 'fs_delete']);

/**
 * Starts the sidecar: a WebSocket server bound to 127.0.0.1 that exposes one {@link AgentSession}
 * to the IDE. Connections must come from an allowed origin and open with a `hello` carrying the token.
 */
export async function startServer(opts: ServerOptions): Promise<RunningServer> {
  const token = opts.token ?? randomBytes(24).toString('hex');
  const clients = new Set<WebSocket>();

  const sendTo = (ws: WebSocket, msg: ServerMessage) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  };
  const broadcast = (msg: ServerMessage) => {
    const text = JSON.stringify(msg);
    for (const ws of clients) if (ws.readyState === WebSocket.OPEN) ws.send(text);
  };

  const session = new AgentSession({
    workspace: opts.workspace,
    send: broadcast,
    ...(opts.initialSettings ? { initialSettings: opts.initialSettings } : {}),
    ...(opts.createClient ? { createClient: opts.createClient } : {}),
    ...(opts.persistLogs === undefined ? {} : { persistLogs: opts.persistLogs }),
  });
  await session.init();
  const fs = new FsService(opts.workspace, session.ignorePatterns);

  const wss = new WebSocketServer({
    host: '127.0.0.1',
    port: opts.port ?? 0,
    maxPayload: 16 * 1024 * 1024,
    verifyClient: (info, done) => {
      if (isAllowedOrigin(info.origin)) done(true);
      else done(false, 403, 'Origin not allowed');
    },
  });
  await new Promise<void>((resolve, reject) => {
    wss.once('listening', resolve);
    wss.once('error', reject);
  });
  const port = (wss.address() as AddressInfo).port;

  const watcher =
    opts.watch === false
      ? undefined
      : watchWorkspace(opts.workspace.root, (paths) => broadcast({ type: 'fs_changed', paths }), {
          extraIgnores: session.ignorePatterns,
        });

  const fsError = (ws: WebSocket, requestId: string, err: unknown) => {
    const code = err instanceof FsError ? err.code : 'fs_error';
    sendTo(ws, {
      type: 'error',
      requestId,
      code,
      message: err instanceof Error ? err.message : String(err),
    });
  };

  const handleFs = async (ws: WebSocket, msg: Extract<ClientMessage, { type: `fs_${string}` }>) => {
    try {
      switch (msg.type) {
        case 'fs_list': {
          const r = await fs.list(msg.path);
          sendTo(ws, {
            type: 'fs_listing',
            requestId: msg.requestId,
            path: r.path,
            entries: r.entries,
          });
          return;
        }
        case 'fs_read':
          sendTo(ws, { type: 'fs_file', requestId: msg.requestId, file: await fs.read(msg.path) });
          return;
        case 'fs_write': {
          const r = await fs.write(msg.path, msg.content, msg.expectedMtimeMs);
          sendTo(ws, { type: 'fs_ok', requestId: msg.requestId, path: r.path, mtimeMs: r.mtimeMs });
          return;
        }
        case 'fs_create': {
          const p = await fs.create(msg.path, msg.kind);
          sendTo(ws, { type: 'fs_ok', requestId: msg.requestId, path: p });
          return;
        }
        case 'fs_rename': {
          const p = await fs.rename(msg.from, msg.to);
          sendTo(ws, { type: 'fs_ok', requestId: msg.requestId, path: p });
          return;
        }
        case 'fs_delete':
          await fs.delete(msg.path);
          sendTo(ws, { type: 'fs_ok', requestId: msg.requestId, path: msg.path });
          return;
      }
    } catch (err) {
      fsError(ws, msg.requestId, err);
    }
  };

  wss.on('connection', (ws) => {
    let authed = false;
    let alive = true;
    const helloTimer = setTimeout(() => {
      if (!authed) ws.close(4401, 'hello timeout');
    }, opts.helloTimeoutMs ?? 5000);
    ws.on('pong', () => (alive = true));

    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (isBinary) return ws.close(4400, 'text frames only');
      let json: unknown;
      try {
        json = JSON.parse(data.toString());
      } catch {
        return sendTo(ws, {
          type: 'error',
          code: 'bad_json',
          message: 'Message is not valid JSON.',
        });
      }
      const parsed = ClientMessage.safeParse(json);
      if (!parsed.success) {
        return sendTo(ws, {
          type: 'error',
          code: 'bad_message',
          message: parsed.error.issues
            .map((i) => `${i.path.join('.') || 'message'}: ${i.message}`)
            .join('; '),
        });
      }
      const msg = parsed.data;

      if (!authed) {
        if (msg.type !== 'hello' || !tokensMatch(msg.token, token)) {
          return ws.close(4401, 'unauthorized');
        }
        if (msg.protocolVersion !== PROTOCOL_VERSION) {
          sendTo(ws, {
            type: 'error',
            code: 'protocol_mismatch',
            message: `The agent speaks protocol ${PROTOCOL_VERSION}, the UI ${msg.protocolVersion}. Update both from the same commit.`,
          });
          return ws.close(4426, 'protocol mismatch');
        }
        authed = true;
        clearTimeout(helloTimer);
        clients.add(ws);
        sendTo(ws, {
          type: 'hello_ack',
          protocolVersion: PROTOCOL_VERSION,
          workspace: opts.workspace.root,
          settings: session.currentSettings,
          taskId: session.currentTaskId,
        });
        for (const m of session.snapshot()) sendTo(ws, m);
        return;
      }

      if (msg.type === 'ping') return sendTo(ws, { type: 'pong' });
      if (msg.type === 'hello') return; // duplicate hello: ignore
      if (FS_OPS.has(msg.type)) {
        void handleFs(ws, msg as Extract<ClientMessage, { type: `fs_${string}` }>);
        return;
      }
      void session.handle(msg).catch((err: unknown) => {
        sendTo(ws, {
          type: 'error',
          code: 'internal',
          message: err instanceof Error ? err.message : String(err),
        });
      });
    });

    ws.on('close', () => {
      clearTimeout(helloTimer);
      clients.delete(ws);
    });
    ws.on('error', () => undefined);
    // Dead-connection detection.
    const beat = setInterval(() => {
      if (!alive) return ws.terminate();
      alive = false;
      ws.ping();
    }, opts.heartbeatMs ?? 20_000);
    beat.unref();
    ws.on('close', () => clearInterval(beat));
  });

  return {
    port,
    token,
    session,
    async close() {
      watcher?.close();
      session.dispose();
      for (const ws of wss.clients) ws.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    },
  };
}

/** The line the Tauri shell reads from the sidecar's stdout to learn where to connect. */
export function readyLine(server: RunningServer, workspaceRoot: string): string {
  const info: ReadyInfo = {
    port: server.port,
    token: server.token,
    protocolVersion: PROTOCOL_VERSION,
    workspace: workspaceRoot,
  };
  return `${READY_PREFIX}${JSON.stringify(info)}`;
}
