/** Limits and settings shared by all tools. Overridable from `.localpilot.json` (Phase 6). */
export interface ToolConfig {
  /** Default and maximum lines returned by one `read_file` call. */
  maxReadLines: number;
  /** Longer lines are cut in tool output. */
  maxLineChars: number;
  /** Model-facing tool output is truncated (head + tail) to this many characters. */
  maxOutputChars: number;
  /** Files larger than this are not read or edited. */
  maxFileBytes: number;
  commandTimeoutMs: number;
  /** Upper bound for a per-call `timeout_ms`. */
  maxCommandTimeoutMs: number;
  /** Raw command output kept in memory (head + tail). */
  maxCommandOutputBytes: number;
  grepMaxResults: number;
  grepTimeoutMs: number;
  listMaxEntries: number;
  /** Extra gitignore-style patterns hidden from list/grep. */
  ignoredPaths: readonly string[];
  /** Command prefixes treated as read-only (e.g. "pnpm test", "tsc --noEmit"). */
  allowCommands: readonly string[];
  /** Override the bundled ripgrep binary. */
  rgPath?: string;
  /** Shell used by `run_terminal_command`; defaults to PowerShell on Windows, /bin/sh elsewhere. */
  shell?: { file: string; args: readonly string[] };
}

export const DEFAULT_TOOL_CONFIG: ToolConfig = {
  maxReadLines: 200,
  maxLineChars: 500,
  maxOutputChars: 8000,
  maxFileBytes: 2 * 1024 * 1024,
  commandTimeoutMs: 60_000,
  maxCommandTimeoutMs: 600_000,
  maxCommandOutputBytes: 512 * 1024,
  grepMaxResults: 50,
  grepTimeoutMs: 30_000,
  listMaxEntries: 400,
  ignoredPaths: [],
  allowCommands: [],
};

export function resolveToolConfig(overrides: Partial<ToolConfig> = {}): ToolConfig {
  return { ...DEFAULT_TOOL_CONFIG, ...overrides };
}
