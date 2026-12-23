import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ChatRecord } from '@localpilot/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileChatStore, MAX_REPLAY_RECORDS, MemoryChatStore } from './chat-store.js';

const user = (taskId: string, text: string): ChatRecord => ({
  kind: 'user',
  at: 't',
  taskId,
  text,
});
const event = (taskId: string): ChatRecord => ({
  kind: 'event',
  at: 't',
  taskId,
  event: { type: 'thought', step: 1, text: 'hm' },
});
const finished = (taskId: string): ChatRecord => ({
  kind: 'finished',
  at: 't',
  taskId,
  status: 'done',
  message: 'ok',
  verified: true,
  steps: 2,
  changedFiles: [],
});

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'lp-chat-'));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

describe.each([
  ['file store', () => new FileChatStore(path.join(dir, '.localpilot', 'chats'))],
  ['memory store', () => new MemoryChatStore()],
])('%s', (_name, make) => {
  it('stores records in order and lists chats newest first with title and task count', async () => {
    const store = make();
    const a = await store.create();
    store.append(a, user('t1', 'fix the add bug\nmore detail'));
    store.append(a, event('t1'));
    store.append(a, finished('t1'));
    store.append(a, user('t2', 'now add tests'));
    await new Promise((r) => setTimeout(r, 15));
    const b = await store.create();
    store.append(b, user('t3', 'x'.repeat(200)));
    await store.flush();

    expect((await store.load(a)).map((r) => r.kind)).toEqual(['user', 'event', 'finished', 'user']);
    const list = await store.list();
    expect(list.map((c) => c.id)).toEqual([b, a]);
    expect(list[1]).toMatchObject({ title: 'fix the add bug', tasks: 2 });
    expect(list[0]?.title).toHaveLength(80);
    expect(await store.latest()).toBe(b);
  });

  it('hides chats that never got a task and removes deleted ones', async () => {
    const store = make();
    const empty = await store.create();
    const used = await store.create();
    store.append(used, user('t', 'hello'));
    expect((await store.list()).map((c) => c.id)).toEqual([used]);
    await store.remove(used);
    expect(await store.list()).toEqual([]);
    expect(await store.load(empty)).toEqual([]);
  });
});

describe('file store', () => {
  it('ignores damaged lines, unknown records and a half-written tail', async () => {
    const chats = path.join(dir, 'chats');
    const store = new FileChatStore(chats);
    const id = await store.create();
    await writeFile(
      path.join(chats, `${id}.jsonl`),
      [
        JSON.stringify(user('t', 'hi')),
        'not json',
        JSON.stringify({ kind: 'martian' }),
        '{"kind":"us',
      ].join('\n'),
    );
    expect(await store.load(id)).toEqual([user('t', 'hi')]);
  });

  it('replays only the most recent records of a very long chat', async () => {
    const store = new FileChatStore(path.join(dir, 'chats'));
    const id = await store.create();
    for (let i = 0; i < MAX_REPLAY_RECORDS + 50; i++) store.append(id, event(`t${i}`));
    const records = await store.load(id);
    expect(records).toHaveLength(MAX_REPLAY_RECORDS);
    expect(records.at(-1)).toMatchObject({ taskId: `t${MAX_REPLAY_RECORDS + 49}` });
  });

  it('refuses ids that could escape the folder, and keeps chats out of git status', async () => {
    const store = new FileChatStore(path.join(dir, '.localpilot', 'chats'));
    expect(() => store.append('../../evil', user('t', 'x'))).toThrow(/Invalid chat id/);
    await store.create();
    expect(await readdir(path.join(dir, '.localpilot'))).toContain('.gitignore');
  });
});
