import { appendFile, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

export interface SessionLogEntry {
  at: string;
  kind: string;
  data: unknown;
}

/** Append-only record of a run (events, handoff packets, repairs) for debugging. Local files only. */
export interface SessionLog {
  readonly id: string;
  append(kind: string, data: unknown): void;
  flush(): Promise<void>;
}

/** Keeps entries in memory; used by tests and when logging is disabled. */
export class MemorySessionLog implements SessionLog {
  readonly entries: SessionLogEntry[] = [];
  constructor(readonly id = 'memory') {}
  append(kind: string, data: unknown): void {
    this.entries.push({ at: new Date().toISOString(), kind, data });
  }
  of(kind: string): unknown[] {
    return this.entries.filter((e) => e.kind === kind).map((e) => e.data);
  }
  flush(): Promise<void> {
    return Promise.resolve();
  }
}

/** Writes JSON lines to `<dir>/<id>.jsonl`. Writes are queued so callers never wait on disk. */
export class FileSessionLog implements SessionLog {
  private chain: Promise<void> = Promise.resolve();
  readonly file: string;

  constructor(
    dir: string,
    readonly id: string,
  ) {
    this.file = path.join(dir, `${id}.jsonl`);
    this.chain = mkdir(dir, { recursive: true }).then(() => undefined);
  }

  append(kind: string, data: unknown): void {
    const line = `${JSON.stringify({ at: new Date().toISOString(), kind, data })}\n`;
    this.chain = this.chain.then(() => appendFile(this.file, line, 'utf8')).catch(() => undefined);
  }

  flush(): Promise<void> {
    return this.chain;
  }
}

/** A short, sortable, filesystem-safe session id. */
export function newSessionId(now: Date = new Date()): string {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-');
  return `${stamp}-${Math.random().toString(36).slice(2, 6)}`;
}

/**
 * Creates `<workspace>/.localpilot/` with a catch-all `.gitignore`, so session logs and other local
 * state never show up in the user's `git status`. Returns the sessions directory.
 */
export async function ensureLocalpilotDir(workspaceRoot: string): Promise<string> {
  const dir = path.join(workspaceRoot, '.localpilot');
  await mkdir(path.join(dir, 'sessions'), { recursive: true });
  await writeFile(path.join(dir, '.gitignore'), '*\n', { flag: 'wx' }).catch(() => undefined);
  return path.join(dir, 'sessions');
}

/** Keeps the newest `keep` session logs in `dir` (ids sort by time) and deletes the rest. */
export async function pruneOldLogs(dir: string, keep = 40): Promise<void> {
  try {
    const files = (await readdir(dir)).filter((f) => f.endsWith('.jsonl')).sort();
    for (const f of files.slice(0, Math.max(0, files.length - keep))) {
      await rm(path.join(dir, f), { force: true });
    }
  } catch {
    /* housekeeping only */
  }
}
