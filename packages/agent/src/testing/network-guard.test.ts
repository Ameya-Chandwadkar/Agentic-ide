import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import net from 'node:net';
import { describe, expect, it } from 'vitest';
import { blockedHosts } from './network-guard.js';

describe('network guard (applies to every agent test)', () => {
  it('blocks raw sockets to non-local hosts', () => {
    expect(() => net.connect({ host: 'example.com', port: 80 })).toThrow(/Network guard/);
    expect(blockedHosts).toContain('example.com');
  });

  it('blocks fetch to non-local hosts', async () => {
    const err: unknown = await fetch('http://example.org/').then(
      () => undefined,
      (e: unknown) => e,
    );
    const text = String(err) + String((err as { cause?: unknown } | undefined)?.cause);
    expect(text).toMatch(/Network guard/);
  });

  it('allows localhost (the model endpoint)', async () => {
    const server = createServer((_req, res) => res.end('ok'));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    try {
      expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe('ok');
      expect(await (await fetch(`http://localhost:${port}/`)).text()).toBe('ok');
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
