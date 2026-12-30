import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { type Client, createClient, type Effects, type Read } from '../src/index.js';
import { Server } from './server.js';
import { schema, type Shop } from './shop.js';

// what a newer server may say to a client that is on a device already: the stories of protocol/client

const effects: Effects<Shop> = { renameBook: (draft, { id, title }) => { draft.update('book', id, { title }); } };
const story = (name: string): { readonly response: object } => JSON.parse(readFileSync(new URL(`./protocol/client/${name}.json`, import.meta.url), 'utf8')) as { response: object };
const pass = (ms = 20): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);
const titles = (read: Read<readonly { readonly title: string }[] | null>): string[] | undefined => read.state.data?.map(({ title }) => title);
let server: Server;
let sync: Client<Shop>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValue(0);
  server = new Server();
  server.books = server.books.slice(0, 2);
  sync = createClient<Shop>({ schema, effects, fetch: server.fetch, surroundings: { isVisible: () => true, watch: () => () => undefined } });
});

afterEach(async () => {
  await sync.close({ pending: 'discard' });
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('a command with an unknown outcome is still at work', async () => {
  const books = sync.read('books', {}, { title: true }, { limit: 2 });
  books.subscribe(() => undefined);
  await pass();
  server.troubles.push(() => Response.json(story('01-unknown-outcome').response));
  let end: unknown = 'not yet';
  sync.run('renameBook', { id: 1, title: 'Dune' }).done.then((result) => { end = result; }, (error: unknown) => { end = error; });
  await pass(100);

  expect([end, titles(books), sync.queue.state.rejected]).toEqual(['not yet', ['Dune', 'Book 2'], []]);
  expect(sync.queue.state.waiting).toMatchObject([{ name: 'renameBook', error: { code: 'at_work' } }]);

  await pass(2000); // the same number goes once more, so it is not done twice
  expect([end, titles(books), server.sent()]).toEqual([null, ['Dune', 'Book 2'], [['1 renameBook'], ['1 renameBook']]]);
});

it('data do not hold a command with an unknown outcome, when it comes with them', async () => {
  const books = sync.read('books', {}, { title: true }, { limit: 2 });
  books.subscribe(() => undefined);
  await pass();
  server.command = () => 'at work';
  sync.run('renameBook', { id: 1, title: 'Dune' });
  await pass(100);
  server.troubles.push((asked) => Response.json({ ...(story('01-unknown-outcome').response), reads: Object.fromEntries(Object.entries(asked.reads).map(([name]) => [name, { kind: 'same', mark: asked.reads[name]?.mark ?? null }])) }));
  books.refresh();
  await pass();

  expect(titles(books)).toEqual(['Dune', 'Book 2']);
  expect(sync.queue.state.waiting).toHaveLength(1);

  const { length } = server.requests;
  books.refresh(); // the answer has done the read no harm
  await pass();
  expect(server.requests).toHaveLength(length + 1);
});

it('an unknown answer to one portion hinders neither the others nor what is shown', async () => {
  const books = sync.read('books', {}, { title: true }, { limit: 2 });
  const book = sync.read('book', { id: 1 }, { title: true });
  books.subscribe(() => undefined);
  book.subscribe(() => undefined);
  await pass();
  server.troubles.push(() => Response.json(story('02-unknown-kind').response));
  books.refresh();
  book.refresh();
  await pass(500);

  expect([titles(books), books.state.error?.code, books.state.error?.message]).toEqual([['Book 1', 'Book 2'], 'broken_answer', 'The server has answered "patch", which this version of the client does not know.']);
  expect([book.state.data?.title, book.state.error]).toEqual(['Dune', null]);
  expect(server.requests).toHaveLength(2);

  books.refresh();
  await pass();
  expect(books.state.error).toBeNull();
});
