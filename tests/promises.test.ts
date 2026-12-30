import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as centrifugo from '../src/centrifugo.js';
import * as sync from '../src/index.js';
import { Server } from './server.js';
import { schema, type Shop } from './shop.js';

// what only a major version may change: see "What is promised" in the README

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-31T12:00:00Z'));
});

afterEach(() => { vi.useRealTimers(); });

it('exports only what is promised', () => {
  expect(Object.keys(sync).sort()).toEqual(['PendingCommands', 'ReadFailure', 'Rejected', 'WrongCommand', 'WrongRead', 'createClient', 'hasMore', 'indexedDb', 'many', 'memory', 'repeat']);
  expect(Object.keys(centrifugo)).toEqual(['centrifugo']);
});

it('sends the commands that version 1.0 has left on a device', async () => {
  const left = JSON.parse(readFileSync(new URL('./device/1.json', import.meta.url), 'utf8')) as Readonly<Record<'meta' | 'commands', readonly (readonly [sync.TableKey, sync.Json])[]>>;
  const storage = sync.memory();
  const open = await storage.open();
  await open.change(async (tables) => {
    for (const table of ['meta', 'commands'] as const) {
      for (const [key, value] of left[table]) {
        await tables.put(table, key, value);
      }
    }
  });
  const server = new Server();
  const client = sync.createClient<Shop>({ schema, storage, fetch: server.fetch, surroundings: { isVisible: () => true, watch: () => () => undefined } });
  await vi.advanceTimersByTimeAsync(1000);

  expect(server.sent().flat()).toEqual(['1 renameBook', '2 createBook', '3 renameBook']);
  expect(server.books.map(({ title }) => title)).toEqual(['Dune', 'Book 2', 'Book 3', 'Book 4', 'Book 5', 'Newer']);
  expect(client.queue.state.waiting).toEqual([]);
  expect(client.queue.state.rejected).toMatchObject([{ name: 'renameBook', reason: { code: 'title_taken' } }]);
  await client.close();
});
