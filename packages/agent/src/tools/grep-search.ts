import { createRequire } from 'node:module';
import { z } from 'zod';
import { runProcess } from '../process/run-process.js';
import { DEFAULT_IGNORES } from '../workspace/ignore.js';
import { truncateMiddle } from '../workspace/text-file.js';
import { defineTool, failure } from './types.js';

export const grepSearchArgs = z.object({
  pattern: z.string().min(1).describe('Regular expression (Rust regex syntax) or literal text.'),
  literal: z.boolean().default(false).describe('Treat pattern as literal text, not a regex.'),
  path: z.string().default('.').describe('File or directory to search, relative to the root.'),
  glob: z.string().optional().describe('Only search files matching this glob, e.g. "*.ts".'),
  case_sensitive: z
    .boolean()
    .optional()
    .describe('Default: case-insensitive unless the pattern has uppercase letters.'),
  max_results: z.number().int().min(1).max(200).optional().describe('Default 50.'),
});

export interface GrepMatch {
  path: string;
  line: number;
  text: string;
}

const RgMatchEvent = z.object({
  type: z.literal('match'),
  data: z.object({
    path: z.object({ text: z.string() }),
    line_number: z.number(),
    lines: z.object({ text: z.string() }),
  }),
});

let installedRg: string | undefined;

/**
 * Which ripgrep to run: the config override, `LOCALPILOT_RG` (set by the packaged app, which ships
 * its own), the copy installed with the `@vscode/ripgrep` package, else `rg` from PATH. The package
 * is loaded lazily so a bundled agent does not need it.
 */
export function resolveRgPath(override?: string): string {
  if (override) return override;
  const fromEnv = process.env['LOCALPILOT_RG'];
  if (fromEnv) return fromEnv;
  installedRg ??= (() => {
    try {
      return (createRequire(import.meta.url)('@vscode/ripgrep') as { rgPath: string }).rgPath;
    } catch {
      return 'rg';
    }
  })();
  return installedRg;
}

export const grepSearchTool = defineTool({
  name: 'grep_search',
  description:
    'Search file contents with ripgrep. Respects .gitignore. Returns matching lines grouped by ' +
    'file with line numbers (capped; narrow with path/glob for more).',
  effect: 'read',
  argsSchema: grepSearchArgs,
  async execute(args, ctx) {
    const { rel } = await ctx.workspace.resolve(args.path);
    const max = args.max_results ?? ctx.config.grepMaxResults;

    // `--sort path` makes results (and which ones survive the cap) deterministic.
    // `--no-require-git` applies .gitignore even when the workspace isn't a git repo (like list_dir).
    const rgArgs = [
      '--json',
      '--no-require-git',
      '--sort',
      'path',
      '--max-columns',
      '500',
      '--max-columns-preview',
      '--max-filesize',
      '1M',
    ];
    if (args.case_sensitive === true) rgArgs.push('--case-sensitive');
    else if (args.case_sensitive === false) rgArgs.push('--ignore-case');
    else rgArgs.push('--smart-case');
    if (args.literal) rgArgs.push('--fixed-strings');
    if (args.glob) rgArgs.push('--glob', args.glob);
    for (const p of [...DEFAULT_IGNORES, ...ctx.config.ignoredPaths]) {
      rgArgs.push('--glob', `!${p.replace(/\/$/, '')}`);
    }
    rgArgs.push('--regexp', args.pattern, '--', rel);

    const matches: GrepMatch[] = [];
    const result = await runProcess({
      file: resolveRgPath(ctx.config.rgPath),
      args: rgArgs,
      cwd: ctx.workspace.root,
      timeoutMs: ctx.config.grepTimeoutMs,
      maxOutputBytes: 64 * 1024,
      signal: ctx.signal,
      onStdoutLine(line) {
        if (!line.startsWith('{"type":"match"')) return true;
        let json: unknown;
        try {
          json = JSON.parse(line);
        } catch {
          return true;
        }
        const ev = RgMatchEvent.safeParse(json);
        if (!ev.success) return true;
        const text = ev.data.data.lines.text.replace(/\r?\n$/, '');
        matches.push({
          path: ev.data.data.path.text.replace(/\\/g, '/').replace(/^\.\//, ''),
          line: ev.data.data.line_number,
          text: text.length > 300 ? `${text.slice(0, 300)}…` : text,
        });
        return matches.length < max; // stop rg once we have enough
      },
    });

    if (result.aborted) return failure('Search cancelled.');
    if (result.timedOut)
      return failure(
        `Search timed out after ${ctx.config.grepTimeoutMs} ms; narrow the path or glob.`,
      );
    // rg: 0 = matches, 1 = none, 2 = error (possibly with partial results).
    if (result.exitCode === 2 && matches.length === 0 && !result.stoppedEarly) {
      return failure(`grep_search failed: ${result.stderr.trim() || 'ripgrep error'}`);
    }
    if (matches.length === 0) {
      return {
        ok: true,
        output: `No matches for ${JSON.stringify(args.pattern)} in ${rel}.`,
        data: { matches: [], truncated: false },
      };
    }

    const truncated = result.stoppedEarly;
    const byFile = new Map<string, GrepMatch[]>();
    for (const m of matches) byFile.set(m.path, [...(byFile.get(m.path) ?? []), m]);
    const body = [...byFile.entries()]
      .map(([file, ms]) => `${file}\n${ms.map((m) => `  ${m.line}: ${m.text}`).join('\n')}`)
      .join('\n');
    const header = `${matches.length} match(es) in ${byFile.size} file(s)${truncated ? ` (capped at ${max}; narrow the search for more)` : ''}`;
    return {
      ok: true,
      output: truncateMiddle(`${header}\n${body}`, ctx.config.maxOutputChars).text,
      data: { matches, truncated },
    };
  },
});
