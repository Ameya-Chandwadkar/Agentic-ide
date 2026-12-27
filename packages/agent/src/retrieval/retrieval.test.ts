import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { EmbeddingClient } from '@localpilot/llm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveToolConfig } from '../config.js';
import { HashEmbedder } from '../testing/hash-embedder.js';
import { type TempWorkspace, createTempWorkspace } from '../testing/temp-workspace.js';
import { createSemanticSearchTool } from '../tools/semantic-search.js';
import { chunkText } from './chunker.js';
import { VectorIndex } from './vector-index.js';

describe('chunkText', () => {
  it('covers every line with overlap and numbers them from 1', () => {
    const text = Array.from({ length: 120 }, (_, i) => `line ${i + 1}`).join('\n');
    const chunks = chunkText(text, { maxLines: 50, overlapLines: 5 });
    expect(chunks[0]).toMatchObject({ startLine: 1, endLine: 50 });
    expect(chunks[1]?.startLine).toBe(46);
    expect(chunks.at(-1)?.endLine).toBe(120);
  });
  it('prefers to cut at a blank line and handles tiny, empty and huge-line inputs', () => {
    const lines = Array.from({ length: 60 }, (_, i) => (i === 44 ? '' : `code ${i}`));
    expect(chunkText(lines.join('\n'), { maxLines: 50 })[0]?.endLine).toBe(45);
    expect(chunkText('one line\n')).toHaveLength(1);
    expect(chunkText('')).toEqual([]);
    expect(chunkText('x'.repeat(10_000))).toHaveLength(1);
  });
});

describe('VectorIndex', () => {
  let t: TempWorkspace;
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'lp-idx-'));
  });
  afterEach(async () => {
    await t?.cleanup();
    await rm(dir, { recursive: true, force: true });
  });

  const make = (client: EmbeddingClient, model = 'nomic-embed-text') =>
    new VectorIndex({
      workspace: t.ws,
      config: resolveToolConfig(),
      client,
      model,
      dir: path.join(dir, 'index'),
    });

  const FILES = {
    'src/config.ts':
      'export function parseConfigFile(text: string) {\n  // read settings from the config file and validate them\n  return JSON.parse(text);\n}\n',
    'src/network.ts':
      'export async function fetchRemoteHost(url: string) {\n  // open a socket to the remote server and download data\n  return fetch(url);\n}\n',
    'README.md': '# Notes\nnothing about code here\n',
    'node_modules/x/index.js': 'export const config = 1;\n',
    'image.png': 'binary',
  };

  it('ranks by meaning and returns line ranges', async () => {
    t = await createTempWorkspace(FILES);
    const index = make(new HashEmbedder());
    await index.sync();
    const hits = await index.search('read settings from config file');
    expect(hits[0]).toMatchObject({ path: 'src/config.ts', startLine: 1 });
    expect((await index.search('open socket to remote server'))[0]?.path).toBe('src/network.ts');
    expect(index.chunkCount).toBe(3); // node_modules and the png are not indexed
  });

  it('only re-embeds files that changed, and forgets deleted ones', async () => {
    t = await createTempWorkspace(FILES);
    const embedder = new HashEmbedder();
    const index = make(embedder);
    await index.sync();
    const first = embedder.inputs;
    await index.sync();
    expect(embedder.inputs).toBe(first); // nothing changed

    await writeFile(t.file('src/config.ts'), 'export const timeoutSeconds = 30;\n');
    await utimes(t.file('src/config.ts'), new Date(), new Date(Date.now() + 5000));
    await rm(t.file('README.md'));
    await index.sync();
    expect(embedder.inputs).toBe(first + 1);
    expect(index.chunkCount).toBe(2);
  });

  it('persists to disk and a new instance reuses it, but not across embedding models', async () => {
    t = await createTempWorkspace(FILES);
    await make(new HashEmbedder()).sync();
    expect((await readFile(path.join(dir, 'index', 'meta.json'), 'utf8')).length).toBeGreaterThan(
      10,
    );

    const again = new HashEmbedder();
    const reloaded = make(again);
    await reloaded.sync();
    expect(again.inputs).toBe(0); // loaded from disk, nothing stale
    expect((await reloaded.search('config file settings'))[0]?.path).toBe('src/config.ts');

    const other = new HashEmbedder();
    await make(other, 'another-model').sync();
    expect(other.inputs).toBeGreaterThan(0);
  });

  it('survives a damaged index file by rebuilding', async () => {
    t = await createTempWorkspace(FILES);
    await make(new HashEmbedder()).sync();
    await writeFile(path.join(dir, 'index', 'vectors.bin'), 'oops');
    const again = new HashEmbedder();
    await make(again).sync();
    expect(again.inputs).toBeGreaterThan(0);
  });

  it('reports an unavailable embedding model instead of hanging, and keeps partial results usable', async () => {
    t = await createTempWorkspace(FILES);
    const embedder = new HashEmbedder();
    embedder.fail = true;
    const index = make(embedder);
    await expect(index.sync()).rejects.toThrow(/not found/);
    expect(index.lastError).toMatch(/not found/);
    expect(await index.search('anything').catch(() => 'threw')).toEqual([]);
  });
});

describe('semantic_search tool', () => {
  let t: TempWorkspace;
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'lp-idx-'));
  });
  afterEach(async () => {
    await t?.cleanup();
    await rm(dir, { recursive: true, force: true });
  });

  it('answers with path:lines and a preview, and explains when nothing is indexed yet', async () => {
    t = await createTempWorkspace({
      'a.ts': 'export function parseConfigFile(text: string) {\n  return JSON.parse(text);\n}\n',
    });
    const index = new VectorIndex({
      workspace: t.ws,
      config: resolveToolConfig(),
      client: new HashEmbedder(),
      model: 'm',
      dir: path.join(dir, 'i'),
    });
    const tool = createSemanticSearchTool(index);
    const run = async (args: unknown) => {
      const p = await tool.prepare(args, { workspace: t.ws, config: resolveToolConfig() });
      if (!p.ok) throw new Error(p.result.output);
      return p.run();
    };
    const empty = await run({ query: 'parse config file' });
    expect(empty.output).toMatch(/No indexed code yet/);

    await index.sync();
    const r = await run({ query: 'parse config file' });
    expect(r.ok).toBe(true);
    expect(r.output).toContain('a.ts:1-3');
    expect(r.output).toContain('parseConfigFile');
  });

  it('falls back to a helpful failure when the embedding server errors', async () => {
    t = await createTempWorkspace({ 'a.ts': 'const a = 1;\n' });
    const failing = new HashEmbedder();
    const index = new VectorIndex({
      workspace: t.ws,
      config: resolveToolConfig(),
      client: failing,
      model: 'm',
      dir: path.join(dir, 'i'),
    });
    await index.sync();
    failing.fail = true;
    const tool = createSemanticSearchTool(index);
    const p = await tool.prepare(
      { query: 'anything' },
      { workspace: t.ws, config: resolveToolConfig() },
    );
    if (!p.ok) throw new Error('prepare failed');
    const r = await p.run();
    expect(r.ok).toBe(false);
    expect(r.output).toMatch(/grep_search/);
  });
});
