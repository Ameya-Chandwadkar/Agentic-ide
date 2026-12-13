import { type ChildProcess, spawn } from 'node:child_process';

export interface RunProcessOptions {
  file: string;
  args: readonly string[];
  cwd: string;
  timeoutMs: number;
  /** Raw output kept in memory; beyond this only the head and tail are kept. */
  maxOutputBytes: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  /** Live stdout/stderr, for streaming to the UI. */
  onOutput?: (chunk: string) => void;
  /** Called for each complete stdout line (used to parse `rg --json`). Return `false` to stop early, `true` to continue. */
  onStdoutLine?: (line: string) => boolean;
}

export interface ProcessResult {
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  /** True when `onStdoutLine` asked to stop. */
  stoppedEarly: boolean;
  /** Interleaved stdout + stderr. */
  output: string;
  stderr: string;
  outputTruncated: boolean;
  durationMs: number;
  pid: number | undefined;
}

/** Kills a process and all of its descendants. */
export function killTree(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    }).on('error', () => child.kill('SIGKILL'));
  } else {
    try {
      process.kill(-child.pid, 'SIGKILL'); // whole process group (spawned detached)
    } catch {
      child.kill('SIGKILL');
    }
  }
}

/** Head + tail output buffer with a byte budget. */
class OutputBuffer {
  private head = '';
  private tail = '';
  private dropped = 0;
  constructor(private readonly max: number) {}

  push(chunk: string): void {
    const half = Math.floor(this.max / 2);
    if (this.head.length < half) {
      const take = chunk.slice(0, half - this.head.length);
      this.head += take;
      chunk = chunk.slice(take.length);
    }
    if (chunk === '') return;
    this.tail += chunk;
    if (this.tail.length > half) {
      this.dropped += this.tail.length - half;
      this.tail = this.tail.slice(this.tail.length - half);
    }
  }

  get truncated(): boolean {
    return this.dropped > 0;
  }

  toString(): string {
    return this.dropped > 0
      ? `${this.head}\n… [${this.dropped} characters of output dropped] …\n${this.tail}`
      : this.head + this.tail;
  }
}

/**
 * Runs a process with a timeout, abort support and bounded output. Never rejects for process
 * failures (non-zero exit, timeout, abort); only for spawn errors such as a missing executable.
 */
export function runProcess(opts: RunProcessOptions): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn(opts.file, opts.args, {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
    });

    const output = new OutputBuffer(opts.maxOutputBytes);
    const stderr = new OutputBuffer(Math.min(opts.maxOutputBytes, 64 * 1024));
    let timedOut = false;
    let aborted = false;
    let stoppedEarly = false;
    let lineBuffer = '';
    let settled = false;

    const stop = () => killTree(child);
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, opts.timeoutMs);
    const onAbort = () => {
      aborted = true;
      stop();
    };
    if (opts.signal?.aborted) onAbort();
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      output.push(chunk);
      opts.onOutput?.(chunk);
      if (opts.onStdoutLine && !stoppedEarly) {
        lineBuffer += chunk;
        let idx: number;
        while (!stoppedEarly && (idx = lineBuffer.indexOf('\n')) >= 0) {
          const line = lineBuffer.slice(0, idx).replace(/\r$/, '');
          lineBuffer = lineBuffer.slice(idx + 1);
          if (opts.onStdoutLine(line) === false) {
            stoppedEarly = true;
            stop();
          }
        }
      }
    });
    child.stderr.on('data', (chunk: string) => {
      output.push(chunk);
      stderr.push(chunk);
      opts.onOutput?.(chunk);
    });

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      if (opts.onStdoutLine && !stoppedEarly && lineBuffer !== '') opts.onStdoutLine(lineBuffer);
      resolve({
        exitCode,
        timedOut,
        aborted,
        stoppedEarly,
        output: output.toString(),
        stderr: stderr.toString(),
        outputTruncated: output.truncated,
        durationMs: Date.now() - started,
        pid: child.pid,
      });
    };

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      reject(err);
    });
    child.on('close', (code) => finish(code));
  });
}
