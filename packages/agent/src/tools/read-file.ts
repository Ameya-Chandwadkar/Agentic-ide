import { readFile, stat } from 'node:fs/promises';
import { z } from 'zod';
import { decodeText, isProbablyBinary, toLf } from '../workspace/text-file.js';
import { defineTool, failure } from './types.js';

export const readFileArgs = z.object({
  path: z.string().describe('File path relative to the workspace root.'),
  start_line: z.number().int().min(1).optional().describe('First line to read (1-based).'),
  end_line: z.number().int().min(1).optional().describe('Last line to read (inclusive).'),
});

/** Splits into lines; a trailing newline does not create an extra empty line. */
export function splitLines(lfText: string): string[] {
  if (lfText === '') return [];
  const lines = lfText.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

export function numberLines(
  lines: readonly string[],
  firstLine: number,
  maxLineChars: number,
): string {
  const width = String(firstLine + lines.length - 1).length;
  return lines
    .map((line, i) => {
      const text =
        line.length > maxLineChars ? `${line.slice(0, maxLineChars)}… [line truncated]` : line;
      return `${String(firstLine + i).padStart(width)} | ${text}`;
    })
    .join('\n');
}

export const readFileTool = defineTool({
  name: 'read_file',
  description:
    'Read a range of lines from a text file. Returns at most 200 lines per call with line numbers ' +
    '(the "N | " prefix is not part of the file). If truncated, call again with the suggested range.',
  effect: 'read',
  argsSchema: readFileArgs,
  async execute(args, ctx) {
    const { abs, rel } = await ctx.workspace.resolve(args.path);
    const info = await stat(abs);
    if (info.isDirectory()) return failure(`${rel} is a directory; use list_dir.`);
    if (info.size > ctx.config.maxFileBytes) {
      return failure(`${rel} is too large to read (${info.size} bytes); use grep_search instead.`);
    }
    const buf = await readFile(abs);
    if (isProbablyBinary(buf)) return failure(`${rel} looks like a binary file.`);

    const lines = splitLines(toLf(decodeText(buf.toString('utf8')).text));
    const total = lines.length;
    if (total === 0) {
      return {
        ok: true,
        output: `${rel} is empty.`,
        data: { path: rel, total_lines: 0, truncated: false },
      };
    }

    const max = ctx.config.maxReadLines;
    const start = args.start_line ?? 1;
    if (start > total)
      return failure(`start_line ${start} is past the end of ${rel} (${total} lines).`);
    if (args.end_line !== undefined && args.end_line < start) {
      return failure(`end_line ${args.end_line} is before start_line ${start}.`);
    }
    const wantedEnd = Math.min(args.end_line ?? total, total);
    const end = Math.min(wantedEnd, start + max - 1);
    const truncated = end < wantedEnd;
    const nextRange = truncated
      ? { start_line: end + 1, end_line: Math.min(end + max, wantedEnd) }
      : undefined;

    let output = `${rel} (lines ${start}-${end} of ${total})\n${numberLines(lines.slice(start - 1, end), start, ctx.config.maxLineChars)}`;
    if (nextRange) {
      output +=
        `\n[truncated: ${wantedEnd - end} more line(s). Next: read_file ` +
        `${JSON.stringify({ path: rel, ...nextRange })}]`;
    }
    return {
      ok: true,
      output,
      data: {
        path: rel,
        start_line: start,
        end_line: end,
        total_lines: total,
        truncated,
        next_range: nextRange,
      },
    };
  },
});
