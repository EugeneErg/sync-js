import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { type Client, createClient, hasMore, many, memory, repeat, type Storage } from '../src/index.js';
import { schema, type Shop } from './shop.js';
import { World } from './world.js';

let world: World;
let sync: Client<Shop>;
/** Commands never end here: their effects stay. */
const client = (storage: Storage = memory()): Client<Shop> => createClient<Shop>({
  schema,
  storage,
  fetch: (url, init) => ((url as string).endsWith('commands') ? new Promise(() => undefined) : world.fetch(url, init)),
  surroundings: { isVisible: () => true, watch: () => () => undefined },
  effects: {
    createReview: (draft, { id, book, text }) => {
      draft.create('review', id, { text });
      draft.list('book', book, 'reviews', () => true).append(id);
      draft.list('book', book, 'reviews', () => true).prepend(id);
    },
  },
});
const pass = (ms = 10): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);
const review = (id: number, book: number): void => { world.rows.review?.set(id, { text: `r${String(id)}`, book }); };
 
const booksWith = (limit: number) => sync.read('books', {}, { title: true, reviews: many({ limit }, { text: true }) });
const texts = (list: readonly { readonly text: string }[] | undefined): string[] | undefined => list?.map(({ text }) => text);

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValue(0);
  world = new World({
    book: new Map([[1, { title: 'Dune' }], [2, { title: 'Emma' }], [3, { title: 'Solaris' }]]),
    review: new Map(),
    comment: new Map([[1, { text: 'a', parent: null }], [2, { text: 'aa', parent: 1 }], [3, { text: 'ab', parent: 1 }], [4, { text: 'aaa', parent: 2 }], [5, { text: 'aab', parent: 2 }]]),
  });
  [1, 2, 3, 4, 5].forEach((id) => { review(id * 10, 1); });
  [6, 7, 8].forEach((id) => { review(id * 10, 2); });
  sync = client();
});

afterEach(async () => {
  await sync.close({ pending: 'discard' });
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('gives the next page of a list inside of a record', async () => {
  const books = sync.read('books', {}, { title: true, reviews: many({ limit: 2 }, { text: true }) }, { limit: 2 });
  const states: unknown[] = [];
  books.subscribe((state) => { states.push(state); });
  await pass();
  const [dune, emma] = books.state.data ?? [];

  expect(texts(dune?.reviews)).toEqual(['r10', 'r20']);
  expect(hasMore(dune?.reviews ?? [])).toBe(true);

  books.more(dune?.reviews);
  books.more(books.state.data?.[0]?.reviews); // it is on its way already

  expect(hasMore(books.state.data?.[0]?.reviews ?? [])).toBe(false);
  const count = states.length;
  await pass();

  expect(world.pages().at(-1)).toEqual([['1', { size: 4 }]]);
  expect(texts(books.state.data?.[0]?.reviews)).toEqual(['r10', 'r20', 'r30', 'r40']);
  expect(books.state.data?.[0]?.reviews[0]).toBe(dune?.reviews[0]);
  expect(books.state.data?.[1]).toBe(emma);
  expect(states).toHaveLength(count + 1);

  books.more(books.state.data?.[0]?.reviews);
  await pass();

  expect(world.pages().at(-1)).toEqual([['1', { size: 2, after: '40' }]]);
  expect(texts(books.state.data?.[0]?.reviews)).toEqual(['r10', 'r20', 'r30', 'r40', 'r50']);
  expect(hasMore(books.state.data?.[0]?.reviews ?? [])).toBe(false);

  const { length } = world.asked;
  books.more(books.state.data?.[0]?.reviews);
  books.more([]);
  books.more(books.state.data?.[7]?.reviews); // and not the books themselves
  await pass();

  expect(world.asked).toHaveLength(length);
});

it('loses nothing and repeats nothing when records come between the pages', async () => {
  const books = booksWith(2);
  books.subscribe(() => undefined);
  await pass();
  books.more(books.state.data?.[0]?.reviews);
  await pass();
  books.more(books.state.data?.[0]?.reviews);
  await pass();
  [1, 11, 12, 13, 14, 41].forEach((id) => { review(id, 1); });
  world.rows.review?.delete(20);
  books.refresh();
  await pass(100);

  expect(texts(books.state.data?.[0]?.reviews)).toEqual(['r1', 'r10', 'r11', 'r12', 'r13', 'r14', 'r30', 'r40', 'r41', 'r50']);
});

it('takes the replies of a tree, and the replies to them', async () => {
  const comments = sync.read('comments', {}, { text: true, replies: repeat({ limit: 1, total: 1 }) });
  comments.subscribe(() => undefined);
  await pass();

  expect(comments.state.data?.[0]?.replies).toEqual([]);
  expect(hasMore(comments.state.data?.[0]?.replies ?? [])).toBe(true);

  comments.more(comments.state.data?.[0]?.replies);
  await pass();
  comments.more(comments.state.data?.[0]?.replies);
  await pass();

  expect(texts(comments.state.data?.[0]?.replies)).toEqual(['aa', 'ab']);

  comments.more(comments.state.data?.[0]?.replies[0]?.replies);
  await pass();

  expect(texts(comments.state.data?.[0]?.replies[0]?.replies)).toEqual(['aaa']);
  expect(hasMore(comments.state.data?.[0]?.replies[0]?.replies ?? [])).toBe(true);
  expect(texts(comments.state.data?.[0]?.replies)).toEqual(['aa', 'ab']);
});

it('lays the effects on the whole list', async () => {
  const books = booksWith(2);
  books.subscribe(() => undefined);
  await pass();
  books.more(books.state.data?.[1]?.reviews);
  await pass();
  review(61, 2);
  books.refresh(); // one page of three now, and it is the last
  await pass();
  books.more(books.state.data?.[1]?.reviews);
  await pass();
  sync.run('createReview', { id: sync.newId('review'), book: 2, text: 'mine' });

  // it was put at the end and then at the beginning: it stands once
  expect(texts(books.state.data?.[1]?.reviews)).toEqual(['mine', 'r60', 'r61', 'r70', 'r80']);
  expect(books.state.data?.[1]?.reviews[0]?.$pending).toBe(true);
});

it('asks no more for a list whose record is gone', async () => {
  const books = booksWith(2);
  books.subscribe(() => undefined);
  await pass();
  books.more(books.state.data?.[0]?.reviews);
  await pass();
  world.rows.book?.delete(1);
  books.refresh();
  await pass();

  expect(books.state.data?.map(({ title }) => title)).toEqual(['Emma', 'Solaris']);

  books.refresh();
  await pass();

  expect(world.pages().at(-1)).toEqual([]);
});

it('stops with the last one who looks, and goes on with the next one', async () => {
  const books = booksWith(2);
  const stop = books.subscribe(() => undefined);
  await pass();
  const list = books.state.data?.[0]?.reviews;
  books.more(list);
  await pass();
  stop();
  const { length } = world.asked;
  books.more(books.state.data?.[1]?.reviews);
  await pass(120_000);

  expect(world.asked).toHaveLength(length);

  review(11, 1);
  books.subscribe(() => undefined);
  await pass();

  expect(texts(books.state.data?.[0]?.reviews)).toEqual(['r10', 'r11', 'r20', 'r30']);
});

it('tells that the next page has not come', async () => {
  const books = booksWith(2);
  books.subscribe(() => undefined);
  await pass();
  world.portion = ({ name }) => (name === '$record' ? { kind: 'error', error: { code: 'denied', detail: 'Not for you.' } } : null);
  books.more(books.state.data?.[0]?.reviews);
  await pass();

  expect(books.state).toMatchObject({ status: 'ready', stale: true, error: { code: 'denied' } });
  expect(texts(books.state.data?.[0]?.reviews)).toEqual(['r10', 'r20']);

  world.portion = () => null;
  books.refresh();
  await pass();

  expect(books.state).toMatchObject({ stale: false, error: null });
  expect(texts(books.state.data?.[0]?.reviews)).toEqual(['r10', 'r20', 'r30', 'r40']);
});

it('has what was here the last time, without a connection too', async () => {
  const storage = memory();
  const kept: Storage = { open: async () => ({ ...(await opened), isDurable: true }) };
  const opened = storage.open();
  await sync.close();
  sync = client(kept);
  const books = booksWith(2);
  books.subscribe(() => undefined);
  await pass();
  books.more(books.state.data?.[0]?.reviews);
  await pass();
  await sync.close();
  world.isDown = true;
  sync = client(kept);
  const again = booksWith(2);
  again.subscribe(() => undefined);
  await pass();

  expect(texts(again.state.data?.[0]?.reviews)).toEqual(['r10', 'r20']);

  again.more(again.state.data?.[0]?.reviews);
  await pass(1);

  expect(texts(again.state.data?.[0]?.reviews)).toEqual(['r10', 'r20', 'r30', 'r40']);
});

it('keeps apart one list that was asked for twice', async () => {
  const books = sync.read('books', {}, { title: true, reviews: many({ limit: 1 }, { text: true }), 'reviews~2': many({ limit: 2, args: { rating: 5 } }, { rating: true }) });
  books.subscribe(() => undefined);
  await pass();
  books.more(books.state.data?.[0]?.['reviews~2']);
  await pass();

  // the review may lead to a book with reviews of its own, so the list has a name of its own too
  expect(Object.values(world.asked.at(-1) ?? {}).map(({ select }) => select)).toEqual([{ 'reviews~~': { field: 'reviews', args: { rating: 5 }, page: { size: 4 }, select: { rating: true } } }]);
  expect(books.state.data?.[0]?.reviews).toHaveLength(1);
  expect(books.state.data?.[0]?.['reviews~2']).toHaveLength(4);
  expect(books.state.data?.[0]?.['reviews~2'][0]).not.toHaveProperty('text');
});

it('asks for no more at once than the server gives', async () => {
  await sync.close();
  sync = createClient<Shop>({ schema: { ...schema, limits: { ...schema.limits, page: 3 } }, fetch: world.fetch });
  const books = booksWith(2);
  books.subscribe(() => undefined);
  await pass();
  books.more(books.state.data?.[0]?.reviews);
  await pass();

  expect(world.pages().at(-1)).toEqual([['1', { size: 3 }]]);
});

it('takes the root of a read by its list too', async () => {
  const books = sync.read('books', {}, { title: true }, { limit: 1 });
  books.subscribe(() => undefined);
  await pass();
  books.more(books.state.data);
  await pass();

  expect(books.state.data?.map(({ title }) => title)).toEqual(['Dune', 'Emma']);
});
