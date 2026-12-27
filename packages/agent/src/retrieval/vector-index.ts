import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { EmbeddingClient } from '@localpilot/llm';
import type { ToolConfig } from '../config.js';
import { supportedExtensions, walkWorkspaceFiles } from '../context/repo-map.js';
import { decodeText, isProbablyBinary, toLf } from '../workspace/text-file.js';
import type { Workspace } from '../workspace/workspace.js';
import { chunkText } from './chunker.js';

const INDEX_VERSION = 1;
const BATCH = 16;
const MAX_FILE_BYTES = 200 * 1024;
const MAX_CHUNKS = 20_000;
const EXTRA_EXTENSIONS = [
  '.md',
  '.json',
  '.toml',
  '.yaml',
  '.yml',
  '.css',
  '.scss',
  '.html',
  '.sql',
  '.sh',
  '.ps1',
  '.c',
  '.h',
  '.cpp',
  '.hpp',
  '.php',
  '.rb',
  '.swift',
];
const INDEXABLE = new Set([...supportedExtensions(), ...EXTRA_EXTENSIONS]);

interface FileEntry {
  mtimeMs: number;
  size: number;
  /** Line ranges of the chunks, parallel to `vectors`. */
  ranges: { s: number; e: number }[];
  vectors: Float32Array[];
}

interface Meta {
  version: number;
  model: string;
  dim: number;
  files: Record<string, { mtimeMs: number; size: number; ranges: { s: number; e: number }[] }>;
}

export interface SearchHit {
  path: string;
  startLine: number;
  endLine: number;
  score: number;
}

export interface IndexProgress {
  done: number;
  total: number;
}

export interface VectorIndexOptions {
  workspace: Workspace;
  config: ToolConfig;
  client: EmbeddingClient;
  model: string;
  /** Folder for the index files, normally `<workspace>/.localpilot/index`. */
  dir: string;
}

function normalize(v: number[]): Float32Array {
  let norm = 0;
  for (const x of v) norm += x * x;
  norm = Math.sqrt(norm) || 1;
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = (v[i] ?? 0) / norm;
  return out;
}

/** nomic-embed-text was trained with task prefixes; other models ignore them harmlessly or do not need them. */
const prefixFor = (model: string, kind: 'document' | 'query') =>
  /nomic/i.test(model) ? `search_${kind}: ` : '';

/**
 * A small local vector index of the workspace: code is cut into chunks, embedded by a local model
 * (e.g. `nomic-embed-text`) and searched by cosine similarity. Re-indexing is incremental (by file
 * modification time and size) and the index lives in `.localpilot/index/` (never committed).
 */
export class VectorIndex {
  private files = new Map<string, FileEntry>();
  private dim = 0;
  private running: Promise<void> | undefined;
  private loaded = false;
  /** Files seen on the last (or current) sync, for "still building" messages. */
  progress: IndexProgress = { done: 0, total: 0 };
  lastError: string | undefined;

  constructor(private readonly opts: VectorIndexOptions) {}

  get model(): string {
    return this.opts.model;
  }
  get chunkCount(): number {
    let n = 0;
    for (const f of this.files.values()) n += f.vectors.length;
    return n;
  }
  get building(): boolean {
    return this.running !== undefined;
  }

  private metaFile() {
    return path.join(this.opts.dir, 'meta.json');
  }
  private vectorFile() {
    return path.join(this.opts.dir, 'vectors.bin');
  }

  /** Loads a saved index if it was built by the same embedding model. */
  async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const meta = JSON.parse(await readFile(this.metaFile(), 'utf8')) as Meta;
      if (meta.version !== INDEX_VERSION || meta.model !== this.opts.model) return;
      const bin = await readFile(this.vectorFile());
      const floats = new Float32Array(bin.buffer, bin.byteOffset, Math.floor(bin.byteLength / 4));
      let offset = 0;
      const files = new Map<string, FileEntry>();
      for (const [file, info] of Object.entries(meta.files)) {
        const vectors: Float32Array[] = [];
        for (let i = 0; i < info.ranges.length; i++) {
          if (offset + meta.dim > floats.length) throw new Error('index truncated');
          vectors.push(floats.slice(offset, offset + meta.dim));
          offset += meta.dim;
        }
        files.set(file, { ...info, vectors });
      }
      this.files = files;
      this.dim = meta.dim;
    } catch {
      this.files = new Map(); // missing or damaged: rebuild
    }
  }

  private async save(): Promise<void> {
    await mkdir(this.opts.dir, { recursive: true });
    await writeFile(path.join(path.dirname(this.opts.dir), '.gitignore'), '*\n', {
      flag: 'wx',
    }).catch(() => undefined);
    const meta: Meta = { version: INDEX_VERSION, model: this.opts.model, dim: this.dim, files: {} };
    const parts: Float32Array[] = [];
    for (const [file, e] of this.files) {
      meta.files[file] = { mtimeMs: e.mtimeMs, size: e.size, ranges: e.ranges };
      parts.push(...e.vectors);
    }
    const flat = new Float32Array(parts.length * this.dim);
    parts.forEach((v, i) => flat.set(v, i * this.dim));
    // Write both files to temporary names, then swap, so a crash never leaves a mismatched pair.
    const bin = `${this.vectorFile()}.tmp`;
    const js = `${this.metaFile()}.tmp`;
    await writeFile(bin, Buffer.from(flat.buffer, flat.byteOffset, flat.byteLength));
    await writeFile(js, JSON.stringify(meta));
    await rename(bin, this.vectorFile());
    await rename(js, this.metaFile());
  }

  /** Brings the index up to date. Concurrent calls share one run. */
  sync(signal?: AbortSignal, onProgress?: (p: IndexProgress) => void): Promise<void> {
    this.running ??= this.doSync(signal, onProgress).finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async doSync(
    signal?: AbortSignal,
    onProgress?: (p: IndexProgress) => void,
  ): Promise<void> {
    this.lastError = undefined;
    await this.load();
    const all = await walkWorkspaceFiles(this.opts.workspace, this.opts.config);
    const wanted = all.filter((f) => INDEXABLE.has(path.extname(f).toLowerCase()));
    const present = new Set(wanted);
    let dirty = false;
    for (const f of [...this.files.keys()]) {
      if (!present.has(f)) {
        this.files.delete(f);
        dirty = true;
      }
    }

    // Find the files that changed.
    const stale: { rel: string; mtimeMs: number; size: number }[] = [];
    for (const rel of wanted) {
      try {
        const st = await stat(path.join(this.opts.workspace.root, rel));
        if (st.size > MAX_FILE_BYTES) {
          if (this.files.delete(rel)) dirty = true;
          continue;
        }
        const have = this.files.get(rel);
        if (!have || have.mtimeMs !== st.mtimeMs || have.size !== st.size)
          stale.push({ rel, mtimeMs: st.mtimeMs, size: st.size });
      } catch {
        /* vanished */
      }
    }
    this.progress = { done: 0, total: stale.length };
    onProgress?.(this.progress);

    try {
      for (const f of stale) {
        if (signal?.aborted) break;
        if (this.chunkCount >= MAX_CHUNKS) break;
        const buf = await readFile(path.join(this.opts.workspace.root, f.rel));
        if (isProbablyBinary(buf)) {
          this.files.delete(f.rel);
        } else {
          const chunks = chunkText(toLf(decodeText(buf.toString('utf8')).text));
          const vectors: Float32Array[] = [];
          for (let i = 0; i < chunks.length; i += BATCH) {
            const batch = chunks.slice(i, i + BATCH);
            const out = await this.opts.client.embed(
              this.opts.model,
              batch.map((c) => `${prefixFor(this.opts.model, 'document')}${f.rel}\n${c.text}`),
              signal,
            );
            for (const v of out) vectors.push(normalize(v));
          }
          if (vectors[0]) this.dim = vectors[0].length;
          this.files.set(f.rel, {
            mtimeMs: f.mtimeMs,
            size: f.size,
            ranges: chunks.map((c) => ({ s: c.startLine, e: c.endLine })),
            vectors,
          });
        }
        dirty = true;
        this.progress = { done: this.progress.done + 1, total: stale.length };
        onProgress?.(this.progress);
        if (this.progress.done % 25 === 0) await this.save();
      }
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      throw err;
    } finally {
      if (dirty && this.dim > 0) await this.save().catch(() => undefined);
    }
  }

  /** Top matches for a natural-language query. Works on whatever is indexed so far. */
  async search(query: string, k = 8, signal?: AbortSignal): Promise<SearchHit[]> {
    await this.load();
    if (this.files.size === 0) return [];
    const [raw] = await this.opts.client.embed(
      this.opts.model,
      [`${prefixFor(this.opts.model, 'query')}${query}`],
      signal,
    );
    if (!raw) return [];
    const q = normalize(raw);
    if (q.length !== this.dim) return []; // index built with another model size
    const hits: SearchHit[] = [];
    for (const [file, e] of this.files) {
      e.vectors.forEach((v, i) => {
        let dot = 0;
        for (let j = 0; j < v.length; j++) dot += (v[j] ?? 0) * (q[j] ?? 0);
        const r = e.ranges[i];
        if (r) hits.push({ path: file, startLine: r.s, endLine: r.e, score: dot });
      });
    }
    hits.sort((a, b) => b.score - a.score);
    // Keep at most two chunks per file so one big file cannot crowd out everything else.
    const perFile = new Map<string, number>();
    const out: SearchHit[] = [];
    for (const h of hits) {
      const n = perFile.get(h.path) ?? 0;
      if (n >= 2) continue;
      perFile.set(h.path, n + 1);
      out.push(h);
      if (out.length >= k) break;
    }
    return out;
  }
}
