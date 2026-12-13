import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { type ToolConfig, resolveToolConfig } from '../config.js';
import type { ToolContext } from '../tools/types.js';
import { Workspace } from '../workspace/workspace.js';

export interface TempWorkspace {
  /** Parent temp dir; `root` is `<base>/ws`, so tests can place files *outside* the workspace. */
  base: string;
  root: string;
  ws: Workspace;
  ctx: ToolContext;
  file(rel: string): string;
  cleanup(): Promise<void>;
}

export async function createTempWorkspace(
  files: Record<string, string | Buffer> = {},
  config: Partial<ToolConfig> = {},
): Promise<TempWorkspace> {
  const base = await mkdtemp(path.join(tmpdir(), 'lp-agent-'));
  const rootDir = path.join(base, 'ws');
  await mkdir(rootDir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(rootDir, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, content);
  }
  const ws = await Workspace.open(rootDir);
  return {
    base,
    root: ws.root,
    ws,
    ctx: { workspace: ws, config: resolveToolConfig(config) },
    file: (rel) => path.join(ws.root, rel),
    cleanup: () => rm(base, { recursive: true, force: true, maxRetries: 5 }),
  };
}
