import { type IncomingMessage, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface RecordedRequest {
  method: string;
  path: string;
  body: unknown;
}

export type MockHandler = (ctx: {
  req: IncomingMessage;
  res: ServerResponse;
  body: unknown;
}) => void | Promise<void>;

export interface MockServer {
  baseUrl: string;
  requests: RecordedRequest[];
  /** Resolves when the client closes the connection of the n-th request (0-based). */
  closed(index: number): Promise<void>;
  close(): Promise<void>;
}

/** Tiny HTTP server for client tests. Routes are keyed `"METHOD /path"`; unknown routes get 404. */
export async function startMockServer(routes: Record<string, MockHandler>): Promise<MockServer> {
  const requests: RecordedRequest[] = [];
  const closeWaiters: Promise<void>[] = [];

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    const closedPromise = new Promise<void>((resolve) => res.on('close', () => resolve()));
    closeWaiters.push(closedPromise);
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      let body: unknown = undefined;
      if (text) {
        try {
          body = JSON.parse(text);
        } catch {
          body = text;
        }
      }
      const path = (req.url ?? '/').split('?')[0] ?? '/';
      requests.push({ method: req.method ?? 'GET', path, body });
      const handler = routes[`${req.method} ${path}`];
      if (!handler) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: `no route ${req.method} ${path}` }));
        return;
      }
      Promise.resolve(handler({ req, res, body })).catch((err: unknown) => {
        if (!res.headersSent) res.writeHead(500);
        res.end(String(err));
      });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    closed: (index) => closeWaiters[index] ?? Promise.reject(new Error(`no request #${index}`)),
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** Writes NDJSON lines, optionally splitting each line across two writes to test buffering. */
export function writeNdjson(res: ServerResponse, objects: readonly unknown[], split = false): void {
  res.writeHead(200, { 'content-type': 'application/x-ndjson' });
  for (const o of objects) {
    const line = `${JSON.stringify(o)}\n`;
    if (split) {
      const mid = Math.floor(line.length / 2);
      res.write(line.slice(0, mid));
      res.write(line.slice(mid));
    } else {
      res.write(line);
    }
  }
  res.end();
}

export function writeSse(res: ServerResponse, events: readonly unknown[], done = true): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const e of events) res.write(`data: ${JSON.stringify(e)}\n\n`);
  if (done) res.write('data: [DONE]\n\n');
  res.end();
}

/** An Ollama `/api/chat` reply streaming `text` in small pieces. */
export function ollamaChunks(text: string, pieceSize = 4): unknown[] {
  const out: unknown[] = [];
  for (let i = 0; i < text.length; i += pieceSize) {
    out.push({
      message: { role: 'assistant', content: text.slice(i, i + pieceSize) },
      done: false,
    });
  }
  out.push({
    message: { role: 'assistant', content: '' },
    done: true,
    done_reason: 'stop',
    total_duration: 5_000_000,
    prompt_eval_count: 42,
    eval_count: 7,
  });
  return out;
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}
