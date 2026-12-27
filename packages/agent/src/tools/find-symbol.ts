import { readFile, stat } from 'node:fs/promises';
import { z } from 'zod';
import { type Declaration, extractDeclarations, walkWorkspaceFiles } from '../context/repo-map.js';
import { decodeText, isProbablyBinary, toLf } from '../workspace/text-file.js';
import { defineTool } from './types.js';

export const findSymbolArgs = z.object({
  name: z.string().min(1).describe('Function, class, type or method name (case-insensitive).'),
  exact: z.boolean().default(false).describe('Only exact name matches. Default: also partial.'),
  path: z.string().optional().describe('Only search under this folder or file.'),
  max_results: z.number().int().min(1).max(100).optional().describe('Default 30.'),
});

interface Hit {
  path: string;
  decl: Declaration;
  rank: number;
}

const MAX_FILE_BYTES = 400 * 1024;

/** 0 exact, 1 exact ignoring case, 2 prefix, 3 substring, -1 no match. */
export function matchRank(symbol: string, query: string): number {
  if (symbol === query) return 0;
  const s = symbol.toLowerCase();
  const q = query.toLowerCase();
  if (s === q) return 1;
  if (s.startsWith(q)) return 2;
  return s.includes(q) ? 3 : -1;
}

export const findSymbolTool = defineTool({
  name: 'find_symbol',
  description:
    'Find where a function, class, type or method is DEFINED (not where it is used; use grep_search ' +
    'for that). Returns path:line and the declaration, best matches first. Cheaper and more precise ' +
    'than grep_search for "where is X defined".',
  effect: 'read',
  argsSchema: findSymbolArgs,
  async execute(args, ctx) {
    const scope = args.path ? (await ctx.workspace.resolve(args.path)).rel : '';
    const limit = args.max_results ?? 30;
    const files = (await walkWorkspaceFiles(ctx.workspace, ctx.config)).filter(
      (f) => scope === '' || scope === '.' || f === scope || f.startsWith(`${scope}/`),
    );

    const hits: Hit[] = [];
    let scanned = 0;
    for (const rel of files) {
      if (ctx.signal?.aborted) break;
      try {
        const abs = ctx.workspace.root + '/' + rel;
        if ((await stat(abs)).size > MAX_FILE_BYTES) continue;
        const buf = await readFile(abs);
        if (isProbablyBinary(buf)) continue;
        const decls = extractDeclarations(rel, toLf(decodeText(buf.toString('utf8')).text), {
          max: 500,
          methods: true,
        });
        if (decls.length === 0 && !/\.(?:[cm]?[jt]sx?|py|rs|go|java|kt|cs)$/i.test(rel)) continue;
        scanned++;
        for (const decl of decls) {
          const rank = matchRank(decl.name, args.name);
          if (rank < 0 || (args.exact && rank > 1)) continue;
          hits.push({ path: rel, decl, rank });
        }
      } catch {
        /* unreadable file: skip */
      }
    }

    if (hits.length === 0) {
      return {
        ok: true,
        output:
          `No definition matching "${args.name}" in ${scanned} source file(s). ` +
          'Try grep_search for usages, or a shorter / different name.',
        data: { matches: 0, scanned },
      };
    }
    hits.sort(
      (a, b) =>
        a.rank - b.rank ||
        Number(a.decl.nested) - Number(b.decl.nested) ||
        a.path.localeCompare(b.path) ||
        a.decl.line - b.decl.line,
    );
    const shown = hits.slice(0, limit);
    const lines = shown.map((h) => `${h.path}:${h.decl.line}  ${h.decl.signature}`);
    const more =
      hits.length > shown.length ? `\n[${hits.length - shown.length} more not shown]` : '';
    return {
      ok: true,
      output: `${hits.length} match(es) for "${args.name}":\n${lines.join('\n')}${more}\nUse read_file with a line range to see the code.`,
      data: { matches: hits.length, scanned, first: `${shown[0]?.path}:${shown[0]?.decl.line}` },
    };
  },
});
