import type { Endpoint } from './connection.js';

/** True inside the Tauri webview; false in a plain browser (dev server, tests). */
export function isTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export interface SidecarInfo {
  port: number;
  token: string;
  protocolVersion: number;
  workspace: string;
}

export interface OllamaStatus {
  running: boolean;
  started_by_us: boolean;
  message: string;
}

export const endpointOf = (i: Pick<SidecarInfo, 'port' | 'token'>): Endpoint => ({
  url: `ws://127.0.0.1:${i.port}`,
  token: i.token,
});

/** Dev/test convenience: `?port=1234&token=abc` connects a plain browser to a running sidecar. */
export function endpointFromLocation(search: string): Endpoint | null {
  const q = new URLSearchParams(search);
  const port = Number(q.get('port'));
  const token = q.get('token');
  return Number.isInteger(port) && port > 0 && token ? endpointOf({ port, token }) : null;
}

async function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke: tauriInvoke } = await import('@tauri-apps/api/core');
  return tauriInvoke<T>(cmd, args);
}

export async function listen<T>(event: string, handler: (payload: T) => void): Promise<() => void> {
  if (!isTauri()) return () => undefined;
  const { listen: tauriListen } = await import('@tauri-apps/api/event');
  return tauriListen<T>(event, (e) => handler(e.payload));
}

export const desktop = {
  /** Native folder picker. */
  async pickFolder(): Promise<string | null> {
    if (!isTauri()) return null;
    const { open } = await import('@tauri-apps/plugin-dialog');
    const picked = await open({ directory: true, multiple: false, title: 'Open a project folder' });
    return typeof picked === 'string' ? picked : null;
  },
  openWorkspace: (path: string) => invoke<SidecarInfo>('open_workspace', { path }),
  sidecarInfo: () => invoke<SidecarInfo | null>('sidecar_info'),
  ensureOllama: () => invoke<OllamaStatus>('ensure_ollama'),
  ptyOpen: (cwd: string | undefined, cols: number, rows: number) =>
    invoke<number>('pty_open', { cwd, cols, rows }),
  ptyWrite: (id: number, data: string) => invoke<null>('pty_write', { id, data }),
  ptyResize: (id: number, cols: number, rows: number) =>
    invoke<null>('pty_resize', { id, cols, rows }),
  ptyClose: (id: number) => invoke<null>('pty_close', { id }),
};
