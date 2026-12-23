import { type ClientMessage, PROTOCOL_VERSION, ServerMessage } from '@localpilot/protocol';

export type ConnectionStatus = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'failed';

export interface Endpoint {
  url: string;
  token: string;
}

/** A message that needs a `requestId` and gets exactly one reply carrying the same id. */
type RequestMessage = Extract<ClientMessage, { requestId: string }>;
type WithoutId<T> = T extends unknown ? Omit<T, 'requestId'> : never;

export interface ConnectionOptions {
  /** Where to connect. Called again before every reconnect, because a restarted sidecar gets a new port and token. */
  resolve: () => Promise<Endpoint | null>;
  onMessage: (msg: ServerMessage) => void;
  onStatus: (status: ConnectionStatus, detail?: string) => void;
  /** Raw traffic for the debug panel. */
  onTraffic?: (direction: 'in' | 'out', text: string) => void;
  WebSocketImpl?: typeof WebSocket;
  heartbeatMs?: number;
  requestTimeoutMs?: number;
  maxBackoffMs?: number;
}

interface Pending {
  resolve: (m: ServerMessage) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** WebSocket client for the agent sidecar: handshake, typed messages, request/reply, reconnect with backoff. */
export class AgentConnection {
  private ws: WebSocket | undefined;
  private status: ConnectionStatus = 'idle';
  private stopped = true;
  private attempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private heartbeat: ReturnType<typeof setInterval> | undefined;
  private lastSeen = 0;
  private nextId = 1;
  private readonly pending = new Map<string, Pending>();
  private readonly WS: typeof WebSocket;

  constructor(private readonly opts: ConnectionOptions) {
    this.WS = opts.WebSocketImpl ?? WebSocket;
  }

  get current(): ConnectionStatus {
    return this.status;
  }

  start(): void {
    this.stopped = false;
    this.attempt = 0;
    void this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.clearTimers();
    this.ws?.close(1000, 'client closed');
    this.ws = undefined;
    this.failAll(new Error('Connection closed.'));
    this.setStatus('idle');
  }

  /** Fire-and-forget. Returns false when not connected (the caller may show a message). */
  send(msg: ClientMessage): boolean {
    if (this.ws?.readyState !== this.WS.OPEN || this.status !== 'connected') return false;
    const text = JSON.stringify(msg);
    this.opts.onTraffic?.('out', text);
    this.ws.send(text);
    return true;
  }

  /** Sends a message and resolves with the reply that carries its `requestId`. Rejects on an `error` reply or timeout. */
  request(msg: WithoutId<RequestMessage>): Promise<ServerMessage> {
    const requestId = `r${this.nextId++}`;
    return new Promise<ServerMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(
          new Error(
            `No reply to ${msg.type} within ${(this.opts.requestTimeoutMs ?? 30_000) / 1000}s.`,
          ),
        );
      }, this.opts.requestTimeoutMs ?? 30_000);
      this.pending.set(requestId, { resolve, reject, timer });
      if (!this.send({ ...msg, requestId } as ClientMessage)) {
        clearTimeout(timer);
        this.pending.delete(requestId);
        reject(new Error('Not connected to the agent.'));
      }
    });
  }

  // ---------------------------------------------------------------------------------------------

  private setStatus(status: ConnectionStatus, detail?: string): void {
    this.status = status;
    this.opts.onStatus(status, detail);
  }

  private clearTimers(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.reconnectTimer = undefined;
    this.heartbeat = undefined;
  }

  private failAll(err: Error): void {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
      this.pending.delete(id);
    }
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    this.setStatus(this.attempt === 0 ? 'connecting' : 'reconnecting');
    let endpoint: Endpoint | null;
    try {
      endpoint = await this.opts.resolve();
    } catch (err) {
      endpoint = null;
      this.opts.onStatus(this.status, err instanceof Error ? err.message : String(err));
    }
    if (this.stopped) return;
    if (!endpoint) return this.scheduleReconnect();

    const ws = new this.WS(endpoint.url);
    this.ws = ws;
    let authed = false;

    ws.onopen = () => {
      const hello: ClientMessage = {
        type: 'hello',
        protocolVersion: PROTOCOL_VERSION,
        token: endpoint.token,
        client: 'ui',
      };
      ws.send(JSON.stringify(hello));
    };
    ws.onmessage = (ev: MessageEvent) => {
      this.lastSeen = Date.now();
      const text = typeof ev.data === 'string' ? ev.data : '';
      this.opts.onTraffic?.('in', text);
      let parsed;
      try {
        parsed = ServerMessage.safeParse(JSON.parse(text));
      } catch {
        return;
      }
      if (!parsed.success) {
        this.opts.onTraffic?.(
          'in',
          `[unrecognised message dropped: ${parsed.error.issues[0]?.message ?? 'invalid'}]`,
        );
        return;
      }
      const msg = parsed.data;
      if (!authed && msg.type === 'hello_ack') {
        authed = true;
        this.attempt = 0;
        this.lastSeen = Date.now();
        this.heartbeat = setInterval(() => {
          if (Date.now() - this.lastSeen > (this.opts.heartbeatMs ?? 15_000) * 3)
            ws.close(4000, 'heartbeat');
          else this.send({ type: 'ping' });
        }, this.opts.heartbeatMs ?? 15_000);
        this.setStatus('connected');
      }
      if ('requestId' in msg && typeof msg.requestId === 'string') {
        const p = this.pending.get(msg.requestId);
        if (p) {
          this.pending.delete(msg.requestId);
          clearTimeout(p.timer);
          if (msg.type === 'error') p.reject(new Error(msg.message));
          else p.resolve(msg);
          if (msg.type === 'error') this.opts.onMessage(msg);
          return;
        }
      }
      this.opts.onMessage(msg);
    };
    ws.onclose = (ev: CloseEvent) => {
      if (this.heartbeat) clearInterval(this.heartbeat);
      this.heartbeat = undefined;
      if (this.ws === ws) this.ws = undefined;
      this.failAll(new Error('Connection to the agent was lost.'));
      if (this.stopped) return;
      // 4401: wrong token (sidecar restarted); 4426: protocol mismatch; others: network. All retry,
      // except a version mismatch, which cannot fix itself.
      if (ev.code === 4426) {
        this.setStatus(
          'failed',
          'The agent and the UI are different versions. Rebuild both from the same commit.',
        );
        return;
      }
      this.scheduleReconnect();
    };
    ws.onerror = () => undefined; // onclose follows and handles it
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    this.attempt++;
    const delay = Math.min(this.opts.maxBackoffMs ?? 5000, 300 * 2 ** Math.min(this.attempt, 6));
    this.setStatus('reconnecting');
    this.reconnectTimer = setTimeout(() => void this.connect(), delay);
  }
}
