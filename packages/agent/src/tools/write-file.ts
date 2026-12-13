import { readFile, stat } from 'node:fs/promises';
import { z } from 'zod';
import { decodeText, encodeText, isProbablyBinary, toLf } from '../workspace/text-file.js';
import { splitLines } from './read-file.js';
import { defineTool, failure } from './types.js';

export const writeFileArgs = z.object({
  path: z.string().describe('File path relative to the workspace root.'),
  content: z.string().describe('The complete new file content.'),
});

export const writeFileTool = defineTool({
  name: 'write_file',
  description:
    'Create a new file, or completely replace an existing one. For changes to existing files ' +
    'prefer edit_diff. Parent directories are created as needed.',
  effect: 'write',
  argsSchema: writeFileArgs,
  async execute(args, ctx) {
    const { abs, rel } = await ctx.workspace.resolve(args.path);
    let before: string | null = null;
    try {
      const info = await stat(abs);
      if (info.isDirectory()) return failure(`${rel} is a directory.`);
      const buf = await readFile(abs);
      if (isProbablyBinary(buf))
        return failure(`${rel} is a binary file; refusing to overwrite it.`);
      before = buf.toString('utf8');
    } catch (err) {
      if (!(typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOENT')) {
        throw err;
      }
    }

    // Keep the existing file's BOM and line-ending style; new files use LF without BOM.
    const style = before === null ? { bom: false, eol: '\n' as const } : decodeText(before);
    const after = encodeText(toLf(args.content), style);
    if (after === before)
      return failure(`${rel} already has exactly this content; nothing to write.`);

    const lines = splitLines(toLf(args.content)).length;
    return {
      ok: true,
      output: `${before === null ? 'Created' : 'Rewrote'} ${rel} (${lines} line(s)).`,
      data: { path: rel, created: before === null, lines },
      change: { relPath: rel, absPath: abs, before, after },
    };
  },
});
