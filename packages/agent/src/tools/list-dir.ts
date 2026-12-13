import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { IgnoreMatcher } from '../workspace/ignore.js';
import { defineTool, failure } from './types.js';

export const listDirArgs = z.object({
  path: z.string().default('.').describe('Directory relative to the workspace root.'),
  depth: z.number().int().min(1).max(5).default(2).describe('How many levels to descend (1-5).'),
});

export const listDirTool = defineTool({
  name: 'list_dir',
  description:
    'List files and folders as an indented tree (folders end with "/"). Respects .gitignore and ' +
    'skips node_modules, .git, build output, etc.',
  effect: 'read',
  argsSchema: listDirArgs,
  async execute(args, ctx) {
    const { abs, rel } = await ctx.workspace.resolve(args.path);
    if (!(await stat(abs)).isDirectory())
      return failure(`${rel} is not a directory; use read_file.`);

    const ignore = new IgnoreMatcher(ctx.workspace.root, ctx.config.ignoredPaths);
    const max = ctx.config.listMaxEntries;
    const lines: string[] = [];
    let count = 0;
    let truncated = false;

    const walk = async (dirAbs: string, level: number): Promise<void> => {
      const entries = await readdir(dirAbs, { withFileTypes: true }).catch(() => []);
      entries.sort((a, b) => {
        if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
      for (const entry of entries) {
        if (count >= max) {
          truncated = true;
          return;
        }
        const childAbs = path.join(dirAbs, entry.name);
        const childRel = ctx.workspace.relative(childAbs);
        // Symlinked dirs are listed but not followed, so the walk can't leave the workspace.
        const isDir = entry.isDirectory();
        if (await ignore.isIgnored(childRel, isDir)) continue;
        lines.push(
          `${'  '.repeat(level)}${entry.name}${isDir ? '/' : entry.isSymbolicLink() ? ' -> (link)' : ''}`,
        );
        count++;
        if (isDir && level + 1 < args.depth) await walk(childAbs, level + 1);
      }
    };
    await walk(abs, 0);

    const header = `${rel === '.' ? './' : `${rel}/`} (${count} entr${count === 1 ? 'y' : 'ies'}, depth ${args.depth})`;
    const footer = truncated ? `\n[truncated at ${max} entries; list a subdirectory for more]` : '';
    return {
      ok: true,
      output: `${header}\n${lines.join('\n') || '(empty)'}${footer}`,
      data: { path: rel, entries: count, truncated },
    };
  },
});
