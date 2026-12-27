import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import type { VectorIndex } from '../retrieval/vector-index.js';
import { decodeText, toLf } from '../workspace/text-file.js';
import { defineTool } from './types.js';

export const semanticSearchArgs = z.object({
  query: z
    .string()
    .min(2)
    .describe('What the code does, in plain words, e.g. "parse the config file".'),
  max_results: z.number().int().min(1).max(15).optional().describe('Default 6.'),
});

const SNIPPET_LINES = 12;

/** Search by meaning. Only offered when an embedding model is configured (see settings). */
export function createSemanticSearchTool(index: VectorIndex) {
  return defineTool({
    name: 'semantic_search',
    description:
      'Find code by MEANING when you do not know the exact names: describe what you are looking for. ' +
      'Returns path:lines with a short preview. Use grep_search for exact text and find_symbol for known names.',
    effect: 'read',
    argsSchema: semanticSearchArgs,
    async execute(args, ctx) {
      let hits;
      try {
        hits = await index.search(args.query, args.max_results ?? 6, ctx.signal);
      } catch (err) {
        return {
          ok: false,
          output: `Semantic search is unavailable (${err instanceof Error ? err.message : String(err)}). Use grep_search instead.`,
        };
      }
      const note = index.building
        ? ` The index is still being built (${index.progress.done}/${index.progress.total} files), so results may be incomplete.`
        : '';
      if (hits.length === 0) {
        return {
          ok: true,
          output: `No indexed code yet.${note} Use grep_search or find_symbol.`,
          data: { matches: 0 },
        };
      }
      const blocks: string[] = [];
      for (const h of hits) {
        let preview = '';
        try {
          const text = toLf(
            decodeText((await readFile(`${ctx.workspace.root}/${h.path}`)).toString('utf8')).text,
          );
          preview = text
            .split('\n')
            .slice(h.startLine - 1, Math.min(h.endLine, h.startLine - 1 + SNIPPET_LINES))
            .join('\n');
        } catch {
          /* file changed since indexing */
        }
        blocks.push(
          `${h.path}:${h.startLine}-${h.endLine}  (score ${h.score.toFixed(2)})\n${preview}`,
        );
      }
      return {
        ok: true,
        output: `${hits.length} result(s) for "${args.query}":${note}\n\n${blocks.join('\n\n')}\n\nUse read_file with a line range to see more.`,
        data: { matches: hits.length, first: `${hits[0]?.path}:${hits[0]?.startLine}` },
      };
    },
  });
}
