import { describe, expect, it, vi } from 'vitest';
import { main } from './cli.js';

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((s) => (out.push(String(s)), true));
  vi.spyOn(process.stderr, 'write').mockImplementation((s) => (err.push(String(s)), true));
  return { out, err };
}

describe('cli', () => {
  it('prints help and exits 0', async () => {
    const { out } = capture();
    expect(await main(['--help'])).toBe(0);
    expect(out.join('')).toContain('Usage:');
    vi.restoreAllMocks();
  });

  it('rejects missing task and bad flag values with exit code 2', async () => {
    const { err } = capture();
    expect(await main([])).toBe(2);
    expect(await main(['run', 'task', '--mode', 'yolo'])).toBe(2);
    expect(await main(['run', 'task', '--max-steps', '0'])).toBe(2);
    expect(await main(['run', 'task', '--bogus'])).toBe(2);
    expect(err.join('')).toMatch(/--mode must be one of: ask-always, ask-destructive, auto/);
    vi.restoreAllMocks();
  });

  it('rejects a malformed --models list with exit code 2', async () => {
    const { err } = capture();
    expect(await main(['run', 'task', '--models', 'wizard=foo'])).toBe(2);
    expect(await main(['run', 'task', '--models', 'planner'])).toBe(2);
    expect(err.join('')).toMatch(/--models expects role=model pairs/);
    vi.restoreAllMocks();
  });

  it('exits 1 with a helpful message when no model server is reachable', async () => {
    const { err } = capture();
    const code = await main(['run', 'task', '--endpoint', 'http://127.0.0.1:9', '-w', '.']);
    expect(code).toBe(1);
    expect(err.join('')).toMatch(/not reachable|Error/);
    vi.restoreAllMocks();
  });
});
