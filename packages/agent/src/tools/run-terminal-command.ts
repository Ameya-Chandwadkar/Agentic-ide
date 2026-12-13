import { stat } from 'node:fs/promises';
import { z } from 'zod';
import { classifyCommand } from '../policy/command-classifier.js';
import { runProcess } from '../process/run-process.js';
import { truncateMiddle } from '../workspace/text-file.js';
import { defineTool, failure } from './types.js';

export const runTerminalCommandArgs = z.object({
  command: z.string().min(1).describe('Shell command to run in the workspace.'),
  cwd: z.string().default('.').describe('Working directory relative to the workspace root.'),
  timeout_ms: z.number().int().min(1).optional().describe('Default 60000.'),
});

export interface ShellSpec {
  file: string;
  args: readonly string[];
  /** Wraps the user's command (e.g. to fix PowerShell exit codes and encoding). */
  wrap: (command: string) => string;
}

/** PowerShell on Windows (so `ls`, `cat`, … work), POSIX sh elsewhere. */
export function defaultShell(platform: NodeJS.Platform = process.platform): ShellSpec {
  if (platform === 'win32') {
    return {
      file: 'powershell.exe',
      args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command'],
      // UTF-8 output, no progress bars, and a real exit code for both cmdlets and native commands.
      wrap: (command) =>
        "[Console]::OutputEncoding = [Text.Encoding]::UTF8; $ProgressPreference = 'SilentlyContinue'\n" +
        `${command}\n` +
        'if (-not $?) { if ($LASTEXITCODE) { exit $LASTEXITCODE } else { exit 1 } }',
    };
  }
  return { file: '/bin/sh', args: ['-c'], wrap: (command) => command };
}

export const runTerminalCommandTool = defineTool({
  name: 'run_terminal_command',
  description:
    `Run a shell command (${process.platform === 'win32' ? 'PowerShell' : 'sh'}) with the workspace ` +
    'as working directory. Non-interactive (no stdin); killed after the timeout. Use for builds, ' +
    'tests, git status/diff. Commands that modify or delete things may need user approval.',
  effect: 'command',
  argsSchema: runTerminalCommandArgs,
  async subject(args, ctx) {
    const { abs } = await ctx.workspace.resolve(args.cwd);
    return {
      kind: 'command',
      command: args.command,
      classification: classifyCommand(args.command, {
        workspaceRoot: ctx.workspace.root,
        cwd: abs,
        allowCommands: ctx.config.allowCommands,
      }),
    };
  },
  async execute(args, ctx) {
    const { abs, rel } = await ctx.workspace.resolve(args.cwd);
    if (!(await stat(abs)).isDirectory()) return failure(`cwd ${rel} is not a directory.`);

    const shell = ctx.config.shell
      ? { ...ctx.config.shell, wrap: (c: string) => c }
      : defaultShell();
    const timeoutMs = Math.min(
      args.timeout_ms ?? ctx.config.commandTimeoutMs,
      ctx.config.maxCommandTimeoutMs,
    );
    const result = await runProcess({
      file: shell.file,
      args: [...shell.args, shell.wrap(args.command)],
      cwd: abs,
      timeoutMs,
      maxOutputBytes: ctx.config.maxCommandOutputBytes,
      signal: ctx.signal,
      // CI=1 keeps test runners out of watch mode and disables interactive prompts.
      env: { ...process.env, CI: '1', NO_COLOR: '1', FORCE_COLOR: '0', TERM: 'dumb' },
    });

    const status = result.timedOut
      ? `timed out after ${timeoutMs} ms; process tree killed`
      : result.aborted
        ? 'cancelled; process tree killed'
        : `exit code ${result.exitCode ?? 'unknown'}`;
    const body = truncateMiddle(result.output.trimEnd(), ctx.config.maxOutputChars);
    return {
      ok: result.exitCode === 0 && !result.timedOut && !result.aborted,
      output: `$ ${args.command}\n${body.text || '(no output)'}\n[${status}, ${(result.durationMs / 1000).toFixed(1)}s]`,
      data: {
        command: args.command,
        cwd: rel,
        exit_code: result.exitCode,
        timed_out: result.timedOut,
        aborted: result.aborted,
        duration_ms: result.durationMs,
        output_truncated: body.truncated || result.outputTruncated,
        pid: result.pid,
      },
    };
  },
});
