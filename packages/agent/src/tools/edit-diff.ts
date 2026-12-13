import { readFile, stat } from 'node:fs/promises';
import { structuredPatch } from 'diff';
import { z } from 'zod';
import { decodeText, encodeText, isProbablyBinary, toLf } from '../workspace/text-file.js';
import { applyEditBlocks } from './edit-match.js';
import { defineTool, failure } from './types.js';

export const editDiffArgs = z.object({
  path: z.string().describe('File path relative to the workspace root.'),
  blocks: z
    .array(
      z.object({
        search: z
          .string()
          .describe('Exact existing text to find (copy it from read_file, without line numbers).'),
        replace: z.string().describe('Text to put in its place.'),
      }),
    )
    .min(1)
    .describe('Search/replace blocks, applied in order. Each search must match exactly one place.'),
});

export interface LineRange {
  start: number;
  end: number;
}

/** Line ranges in the new file that differ from the old one (for handoff packets / the UI). */
export function changedRanges(
  relPath: string,
  before: string,
  after: string,
): {
  ranges: LineRange[];
  added: number;
  removed: number;
} {
  const patch = structuredPatch(relPath, relPath, before, after, undefined, undefined, {
    context: 0,
  });
  let added = 0;
  let removed = 0;
  const ranges = patch.hunks.map((h) => {
    for (const line of h.lines) {
      if (line.startsWith('+')) added++;
      else if (line.startsWith('-')) removed++;
    }
    return { start: h.newStart, end: h.newStart + Math.max(h.newLines, 1) - 1 };
  });
  return { ranges, added, removed };
}

export const editDiffTool = defineTool({
  name: 'edit_diff',
  description:
    'Edit an existing file with search/replace blocks. Each search must match exactly one place in ' +
    'the file (whitespace differences are tolerated). If a search is ambiguous or not found, ' +
    'nothing is changed and the closest match is returned.',
  effect: 'write',
  argsSchema: editDiffArgs,
  async execute(args, ctx) {
    const { abs, rel } = await ctx.workspace.resolve(args.path);
    let info;
    try {
      info = await stat(abs);
    } catch {
      return failure(`${rel} does not exist. Use write_file to create it.`);
    }
    if (info.isDirectory()) return failure(`${rel} is a directory.`);
    if (info.size > ctx.config.maxFileBytes) return failure(`${rel} is too large to edit.`);
    const buf = await readFile(abs);
    if (isProbablyBinary(buf)) return failure(`${rel} is a binary file.`);

    const before = buf.toString('utf8');
    const decoded = decodeText(before);
    const lf = toLf(decoded.text);
    const outcome = applyEditBlocks(lf, args.blocks);
    if (!outcome.ok) return failure(`Edit to ${rel} not applied. ${outcome.error}`);

    const after = encodeText(outcome.content, decoded);
    if (after === before) return failure(`Edit to ${rel} would not change the file.`);

    const { ranges, added, removed } = changedRanges(rel, lf, outcome.content);
    const fuzzy = outcome.applied.filter((a) => a.strategy !== 'exact').length;
    return {
      ok: true,
      output:
        `Edited ${rel}: ${outcome.applied.length} block(s) applied (+${added} -${removed} lines)` +
        (fuzzy > 0 ? `, ${fuzzy} matched ignoring whitespace/line numbers.` : '.'),
      data: { path: rel, applied: outcome.applied, line_ranges: ranges, added, removed },
      change: { relPath: rel, absPath: abs, before, after },
    };
  },
});
