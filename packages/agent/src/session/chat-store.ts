import { appendFile, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ChatRecord, type ChatSummary } from '@localpilot/protocol';
import { newSessionId } from './session-log.js';

/** Most records replayed when a chat is opened (older ones stay in the file). */
export const MAX_REPLAY_RECORDS = 3000;
/** Chats kept per workspace; the oldest are deleted when a new one is created. */
export const MAX_CHATS = 100;
const MAX_LISTED = 50;

/** Where chats live. Files in `.localpilot/chats/` for real use, memory for tests. */
export interface ChatStore {
  create(): Promise<string>;
  append(chatId: string, record: ChatRecord): void;
  load(chatId: string): Promise<ChatRecord[]>;
  list(): Promise<ChatSummary[]>;
  remove(chatId: string): Promise<void>;
  /** The most recently updated chat, or null. */
  latest(): Promise<string | null>;
  flush(): Promise<void>;
}

const SAFE_ID = /^[A-Za-z0-9-]+$/;

function titleOf(text: string): string {
  const line = text.trim().split(/\r?\n/)[0] ?? '';
  return line.length > 80 ? `${line.slice(0, 79)}…` : line || 'Untitled';
}

/**
 * One JSON-lines file per chat: `<workspace>/.localpilot/chats/<id>.jsonl`. Append-only, so a crash
 * loses at most the last line. Reading skips lines that do not parse or validate.
 */
export class FileChatStore implements ChatStore {
  private chain: Promise<void> = Promise.resolve();
  /** Lines waiting to be written; one append per file per tick instead of one per record. */
  private readonly buffered = new Map<string, string[]>();
  private scheduled = false;

  constructor(private readonly dir: string) {}

  private file(chatId: string): string {
    if (!SAFE_ID.test(chatId)) throw new Error(`Invalid chat id: ${chatId}`);
    return path.join(this.dir, `${chatId}.jsonl`);
  }

  private enqueue(job: () => Promise<void>): void {
    this.chain = this.chain.then(job).catch(() => undefined);
  }

  async create(): Promise<string> {
    await mkdir(this.dir, { recursive: true });
    // Keep the folder out of `git status`, like the rest of .localpilot/.
    await writeFile(path.join(path.dirname(this.dir), '.gitignore'), '*\n', { flag: 'wx' }).catch(
      () => undefined,
    );
    const id = newSessionId();
    await writeFile(this.file(id), '', { flag: 'a' });
    void this.prune();
    return id;
  }

  append(chatId: string, record: ChatRecord): void {
    const file = this.file(chatId);
    const lines = this.buffered.get(file) ?? [];
    lines.push(`${JSON.stringify(record)}\n`);
    this.buffered.set(file, lines);
    if (this.scheduled) return;
    this.scheduled = true;
    setImmediate(() => this.writeBuffered());
  }

  private writeBuffered(): void {
    this.scheduled = false;
    const batch = [...this.buffered];
    this.buffered.clear();
    for (const [file, lines] of batch) {
      const text = lines.join('');
      this.enqueue(() => appendFile(file, text, 'utf8'));
    }
  }

  async load(chatId: string): Promise<ChatRecord[]> {
    await this.flush();
    let text: string;
    try {
      text = await readFile(this.file(chatId), 'utf8');
    } catch {
      return [];
    }
    const records: ChatRecord[] = [];
    for (const line of text.split('\n')) {
      if (!line) continue;
      try {
        const parsed = ChatRecord.safeParse(JSON.parse(line));
        if (parsed.success) records.push(parsed.data);
      } catch {
        /* a half-written last line */
      }
    }
    return records.length > MAX_REPLAY_RECORDS ? records.slice(-MAX_REPLAY_RECORDS) : records;
  }

  private async entries(): Promise<{ id: string; mtimeMs: number }[]> {
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch {
      return [];
    }
    const out: { id: string; mtimeMs: number }[] = [];
    for (const name of names) {
      if (!name.endsWith('.jsonl')) continue;
      const id = name.slice(0, -'.jsonl'.length);
      if (!SAFE_ID.test(id)) continue;
      try {
        out.push({ id, mtimeMs: (await stat(path.join(this.dir, name))).mtimeMs });
      } catch {
        /* removed meanwhile */
      }
    }
    return out.sort((a, b) => b.mtimeMs - a.mtimeMs || b.id.localeCompare(a.id));
  }

  async list(): Promise<ChatSummary[]> {
    await this.flush();
    const out: ChatSummary[] = [];
    for (const { id, mtimeMs } of (await this.entries()).slice(0, MAX_LISTED)) {
      const records = await this.load(id);
      const first = records.find((r) => r.kind === 'user');
      if (!first) continue; // created but never used
      out.push({
        id,
        title: titleOf(first.kind === 'user' ? first.text : ''),
        updatedAt: new Date(mtimeMs).toISOString(),
        tasks: records.filter((r) => r.kind === 'user').length,
      });
    }
    return out;
  }

  async remove(chatId: string): Promise<void> {
    await this.flush();
    await rm(this.file(chatId), { force: true });
  }

  async latest(): Promise<string | null> {
    return (await this.entries())[0]?.id ?? null;
  }

  private async prune(): Promise<void> {
    const all = await this.entries();
    for (const { id } of all.slice(MAX_CHATS)) await rm(this.file(id), { force: true });
  }

  flush(): Promise<void> {
    if (this.buffered.size > 0) this.writeBuffered();
    return this.chain;
  }
}

export class MemoryChatStore implements ChatStore {
  private readonly chats = new Map<string, { records: ChatRecord[]; touched: number }>();
  private clock = 0;

  create(): Promise<string> {
    const id = `mem-${++this.clock}`;
    this.chats.set(id, { records: [], touched: this.clock });
    return Promise.resolve(id);
  }
  append(chatId: string, record: ChatRecord): void {
    const chat = this.chats.get(chatId);
    if (!chat) return;
    chat.records.push(record);
    chat.touched = ++this.clock;
  }
  load(chatId: string): Promise<ChatRecord[]> {
    return Promise.resolve([...(this.chats.get(chatId)?.records ?? [])]);
  }
  list(): Promise<ChatSummary[]> {
    const out: ChatSummary[] = [];
    for (const [id, chat] of [...this.chats].sort((a, b) => b[1].touched - a[1].touched)) {
      const first = chat.records.find((r) => r.kind === 'user');
      if (!first || first.kind !== 'user') continue;
      out.push({
        id,
        title: titleOf(first.text),
        updatedAt: new Date(chat.touched).toISOString(),
        tasks: chat.records.filter((r) => r.kind === 'user').length,
      });
    }
    return Promise.resolve(out);
  }
  remove(chatId: string): Promise<void> {
    this.chats.delete(chatId);
    return Promise.resolve();
  }
  latest(): Promise<string | null> {
    const best = [...this.chats].sort((a, b) => b[1].touched - a[1].touched)[0];
    return Promise.resolve(best?.[0] ?? null);
  }
  flush(): Promise<void> {
    return Promise.resolve();
  }
}
