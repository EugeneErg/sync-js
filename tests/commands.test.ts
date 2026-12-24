import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Client, type ClientOptions, createClient, type Effects, PendingCommands, type Read, type Rejected, type Schema, WrongCommand } from '../src/index.js';
import { Server } from './server.js';
import { schema, type Shop } from './shop.js';

type Books = Read<readonly { readonly $key: string; readonly $pending: boolean; readonly id: number; readonly title: string }[]>;

const effects: Effects<Shop> = {
  createBook: (draft, { id, title, author }) => {
    draft.create('book', id, { title, author: author ?? null });
    draft.read('books', ({ genre }) => genre === undefined).append(id);
  },
  renameBook: (draft, { id, title }) => { draft.update('book', id, { title }); },
};
let server: Server;
let sync: Client<Shop>;
let online: () => void;

const client = (options: Partial<ClientOptions<Shop>> = {}): Client<Shop> =>
  createClient<Shop>({ schema, effects, fetch: server.fetch, surroundings: { isVisible: () => true, watch: (told) => { online = told.online; return () => undefined; } }, ...options });
const pass = (ms = 20): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);
const open = async (limit = 20): Promise<Books> => {
  const read: Books = sync.read('books', {}, { title: true }, { limit });
  read.subscribe(() => undefined);
  await pass();

  return read;
};
const titles = (read: Books): string[] | undefined => read.state.data?.map(({ title, $pending }) => title.replace('Book ', '') + ($pending ? '*' : ''));
const problem = (status: number, code: string) => (): Response => Response.json({ code, detail: `It is ${code}.` }, { status });
const lost = (): Promise<Response> => Promise.reject(new Error('fetch failed'));
const ended = async (done: Promise<unknown>): Promise<unknown> => {
  let end: unknown = 'not yet';
  done.then((result) => { end = result; }, (error: unknown) => { end = (error as Rejected).code; });
  await vi.advanceTimersByTimeAsync(0);

  return end;
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValue(0);
  server = new Server();
  server.books = server.books.slice(0, 2);
  sync = client();
});

afterEach(async () => {
  await sync.close({ pending: 'discard' });
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('a command', () => {
  it('is on the screen at once, and then is what the server has made of it', async () => {
    const books = await open();
    const seen: unknown[] = [];
    books.subscribe(() => { seen.push(titles(books)); });
    const run = sync.run('renameBook', { id: 1, title: 'Dune' });

    expect(seen).toEqual([['1', '2'], ['Dune*', '2']]);
    expect(sync.queue.state.waiting).toEqual([{ id: run.id, name: 'renameBook', args: { id: 1, title: 'Dune' }, isSent: false, attempts: 0, error: null }]);
    await pass(100);

    expect(await ended(run.done)).toBeNull();
    expect(seen).toEqual([['1', '2'], ['Dune*', '2'], ['Dune', '2']]);
    expect(sync.queue.state.waiting).toEqual([]);
    expect(server.requests.at(-2)).toMatchObject({ path: 'commands', commands: [{ seq: 1, name: 'renameBook', args: { id: '1', title: 'Dune' }, seen: [{ t: 'book', k: '1', version: 1, own: [] }] }] });
    expect(server.requests.at(-1)).toMatchObject({ path: 'read', since: 1, waiting: [] });
    await pass(1000);
    expect(server.requests).toHaveLength(3);
  });

  it('gives a result', async () => {
    const run = sync.run('countBooks');
    await pass();

    expect(await ended(run.done)).toBe(2);
  });

  it('that was refused is taken back, and the user is told', async () => {
    const books = await open();
    server.command = () => ({ code: 'title_taken', detail: 'There is such a title.', errors: [{ pointer: '/title', code: 'unique', detail: 'It is taken.' }] });
    const run = sync.run('renameBook', { id: 1, title: 'Dune' });
    expect(titles(books)).toEqual(['Dune*', '2']);
    await pass();

    expect(await ended(run.done)).toBe('title_taken');
    expect(titles(books)).toEqual(['1', '2']);
    expect(sync.queue.state.rejected).toMatchObject([{ id: run.id, name: 'renameBook', args: { id: 1, title: 'Dune' }, reason: { code: 'title_taken', message: 'There is such a title.', violations: [{ pointer: '/title', code: 'unique', detail: 'It is taken.' }] } }]);
    sync.queue.dismiss(run.id);
    expect(sync.queue.state.rejected).toEqual([]);
  });

  it('that breaks the rules of the schema is not sent', async () => {
    const books = await open();
    const run = sync.run('renameBook', { id: 1 } as unknown as { id: number; title: string });
    await pass(100);

    expect(await ended(run.done)).toBe('invalid_args');
    expect(titles(books)).toEqual(['1', '2']);
    expect(server.sent()).toEqual([]);
    expect(sync.queue.state.rejected[0]?.reason.violations).toEqual([{ pointer: '/title', code: 'required', detail: 'It is required.' }]);
    expect(await ended(sync.run('closeShop', { a: 1 } as object as Record<string, never>).done)).toBe('invalid_args');
  });

  it('is a mistake when the schema has no such one', () => {
    // @ts-expect-error there is no such command
    expect(() => sync.run('burnShop', {})).toThrow(new WrongCommand('There is no command "burnShop" in the schema.'));
    expect(() => sync.newId('author')).toThrow(new WrongCommand('There is no command in the schema that creates a "author".'));
    const { protocol, types, reads, limits } = schema;
    const rest = { protocol, types, reads, limits };
    expect(() => client({ schema: rest }).newId('book')).toThrow(WrongCommand);
    // @ts-expect-error there is nothing at all
    expect(() => client({ schema: rest }).run('burnShop', {})).toThrow(WrongCommand);
  });

  it('without an effect changes the screen when the server has answered', async () => {
    await sync.close();
    sync = createClient<Shop>({ schema, fetch: server.fetch });
    const books = await open();
    sync.run('renameBook', { id: 1, title: 'Dune' });
    expect(titles(books)).toEqual(['1', '2']);
    await pass(100);

    expect(titles(books)).toEqual(['Dune', '2']);
  });

  it('whose effect fails does not hinder the others', async () => {
    await sync.close();
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    sync = client({ effects: { ...effects, countBooks: () => { throw new Error('no'); } } });
    const books = await open();
    sync.run('countBooks', {});
    sync.run('renameBook', { id: 1, title: 'Dune' });

    expect(titles(books)).toEqual(['Dune*', '2']);
    expect(error).toHaveBeenCalled();
  });

  it('goes together with those given at one moment', async () => {
    sync.run('renameBook', { id: 1, title: 'a' });
    sync.run('renameBook', { id: 2, title: 'b' });
    await pass(100);

    expect(server.sent()).toEqual([['1 renameBook', '2 renameBook']]);
  });

  it('goes in packs the server takes', async () => {
    await sync.close();
    sync = client({ schema: { ...schema, limits: { page: 200, commands: 2 } } });
    [1, 2, 3].forEach((id) => sync.run('reviseBook', { id }));
    await pass(100);

    expect(server.sent()).toEqual([['1 reviseBook', '2 reviseBook'], ['3 reviseBook']]);
  });

  it('is held by data until they have it, though the answer was asked for before', async () => {
    const books = await open();
    let answer = (): void => undefined;
    const slow = (asked: Parameters<Server['answer']>[0]): Promise<Response> => {
      const late = server.answer(asked);

      return new Promise((resolve) => { answer = () => { resolve(late); }; });
    };
    server.troubles.push(slow);
    books.refresh();
    await pass(); // the read is on its way
    sync.run('renameBook', { id: 1, title: 'Dune' });
    await pass(); // the command is done
    expect([sync.queue.state.waiting.length, titles(books)]).toEqual([0, ['Dune*', '2']]);
    answer();
    await pass(1);
    expect(titles(books)).toEqual(['Dune*', '2']);
    await pass();

    expect(titles(books)).toEqual(['Dune', '2']);
  });

  it('is learned of from the data, when its own answer was lost', async () => {
    const books = await open();
    server.troubles.push((asked) => { server.answer(asked); return lost(); });
    const run = sync.run('renameBook', { id: 1, title: 'Dune' });
    await pass();
    expect(sync.queue.state.waiting).toMatchObject([{ isSent: true, error: { code: 'no_connection' } }]);
    const { length } = server.requests;
    books.refresh();
    await pass();

    expect(await ended(run.done)).toBeNull();
    expect(titles(books)).toEqual(['Dune', '2']);
    await pass(100);
    expect(server.requests).toHaveLength(length + 1); // neither the data nor the command are asked for once more
    expect(server.called).toEqual(['renameBook']);
  });
});

describe('what the data hold', () => {
  const slow = (): { answer: () => void } => {
    const late = { answer: (): void => undefined };
    server.troubles.push((asked) => new Promise((resolve) => { late.answer = () => { resolve(server.answer(asked)); }; }));

    return late;
  };

  it('is told by an answer that came later than that of the command', async () => {
    const books = await open();
    const read = slow();
    books.refresh();
    await pass();
    sync.run('renameBook', { id: 1, title: 'Dune' });
    await pass();
    read.answer();
    await pass();

    expect(titles(books)).toEqual(['Dune', '2']);
    expect(server.called).toHaveLength(1);
  });

  it('is waited for in every request on its way', async () => {
    const books = await open();
    const [one, two] = [slow(), slow()];
    books.refresh();
    await pass();
    const authors = sync.read('books', { genre: 'sf' }, { title: true });
    authors.subscribe(() => undefined);
    await pass();
    sync.run('renameBook', { id: 1, title: 'Dune' });
    await pass();
    two.answer();
    await pass();
    expect(titles(books)).toEqual(['Dune*', '2']);
    one.answer();
    await pass(100);

    expect(titles(books)).toEqual(['Dune', '2']);
  });

  it('may be a record another read knows', async () => {
    await sync.close();
    sync = client({ effects: { countBooks: (draft) => { draft.read('books', () => true).append(2); draft.read('books', () => true).append(99); }, joinBooks: (draft, { ids }) => { ids.forEach((id) => { draft.update('book', id, { title: 'joined' }); }); } } });
    const books = await open();
    server.books = server.books.slice(0, 1);
    const others = sync.read('books', { genre: 'sf' }, { title: true });
    others.subscribe(() => undefined);
    await pass();
    expect(titles(others)).toEqual(['1']);
    server.command = () => 'failed';
    sync.run('countBooks', {});
    expect([titles(others), titles(books)]).toEqual([['1', '2'], ['1', '2']]);
    sync.run('joinBooks', { ids: [1, 1] });

    expect(titles(others)).toEqual(['joined*', '2']);
    await pass();
    expect(server.sent()).toEqual([['1 countBooks', '2 joinBooks']]);
  });

  it('is nothing once the read is gone', async () => {
    vi.stubGlobal('WeakRef', class { deref(): undefined { return undefined; } });
    await open();
    server.command = () => 'failed';
    sync.run('renameBook', { id: 1, title: 'a' });
    await pass();
    vi.unstubAllGlobals();

    expect(server.requests.at(-1)?.commands[0]?.seen).toEqual([{ t: 'book', k: '1', version: null, own: [] }]);
  });

  it('is asked for without the commands when the server does none', async () => {
    await sync.close();
    const { protocol, types, reads, limits } = schema;
    sync = client({ schema: { protocol, types, reads, limits } });
    const books = await open();

    expect([server.requests[0]?.since, titles(books)]).toEqual([undefined, ['1', '2']]);
  });

  it('has no version when the type has none', async () => {
    await sync.close();
    sync = client({ schema: { ...schema, types: JSON.parse(JSON.stringify(schema.types), (name, value: unknown) => (name === 'version' ? undefined : value)) as Schema['types'], limits: { page: 200 } } });
    await open();
    sync.run('renameBook', { id: 1, title: 'a' });
    await pass();

    expect(server.requests.find(({ path }) => path === 'commands')?.commands[0]?.seen).toBeUndefined();
  });
});

describe('a new record', () => {
  it('has a key at once, and the row of a list stays the same when the server gives another', async () => {
    const books = await open();
    const id = sync.newId('book');
    expect(id).toMatch(/^tmp_[\w-]{22}$/);
    sync.run('createBook', { id, title: 'New' });
    sync.run('renameBook', { id, title: 'Newer' });
    expect(books.state.data?.at(-1)).toMatchObject({ $key: id, $pending: true, id, title: 'Newer' });
    await pass(100);

    expect(books.state.data?.at(-1)).toMatchObject({ $key: id, $pending: false, id: 3, title: 'Newer' });
    expect(server.requests.find(({ path }) => path === 'commands')?.commands).toEqual([
      { seq: 1, name: 'createBook', args: { id, title: 'New' } },
      { seq: 2, name: 'renameBook', args: { id, title: 'Newer' }, seen: [{ t: 'book', k: id, version: null, own: [1] }] },
    ]);

    sync.run('renameBook', { id, title: 'Newest' });
    expect(titles(books)).toEqual(['1', '2', 'Newest*']);
    await pass();
    expect(server.requests.findLast(({ path }) => path === 'commands')?.commands).toMatchObject([{ args: { id }, seen: [{ k: id, version: 2, own: [] }] }]);
  });

  it('is opened by its first key, before and after the server knows it', async () => {
    const id = sync.newId('book');
    const book = sync.read('book', { id: id as unknown as number }, { title: true });
    book.subscribe(() => undefined);
    await pass();
    expect([server.requests.length, book.state]).toEqual([0, { data: null, status: 'ready', stale: false, error: null, hasMore: false }]);
    server.portion = ({ args }) => ({ kind: 'full', root: { $: 0 }, refs: [{ t: 'book', k: args?.id as string, v: { revision: 1, title: 'New' } }], mark: null, topics: ['book:3'] });
    sync.run('createBook', { id, title: 'New' });
    expect(book.state.data).toMatchObject({ $key: id, title: 'New', $pending: true });
    await pass(100);

    expect(server.requests.at(-1)?.reads).toMatchObject({ p0: { name: 'book', args: { id: '3' } } });
    expect(book.state.data).toMatchObject({ $key: id, id: 3, title: 'New', $pending: false });
  });

  it('is made with the real key when the project lets the client do it', () => {
    vi.setSystemTime(new Date('2026-12-24T00:00:00Z'));
    const [one, two] = [sync.newId('edition'), sync.newId('edition')];

    expect(one).toMatch(/^01a2a558-f400-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(one).not.toBe(two);
  });

  it('takes with it all that need it, when it is refused', async () => {
    server.command = ({ name }) => (name === 'createBook' ? { code: 'title_taken', detail: 'It is taken.' } : 'failed');
    const id = sync.newId('book');
    const runs = [sync.run('createBook', { id, title: 'New' }), sync.run('continueBook', { id: 1, after: id }), sync.run('createReview', { id: sync.newId('review'), book: id, text: 'a' }), sync.run('reviseBook', { id: 2 })];
    await pass();

    expect(await Promise.all(runs.map(({ done }) => ended(done)))).toEqual(['title_taken', 'dependency_failed', 'dependency_failed', 'not yet']);
    expect(sync.queue.state.rejected.map(({ id: one }) => one)).toEqual(runs.slice(0, 3).map(({ id: one }) => one));
  });

  it('that nobody will create is not waited for', async () => {
    server.troubles.push(() => Response.json({ outcomes: [], failed: [{ seq: 1, error: { code: 'unresolved_id', detail: 'Nothing is known of it.' } }] }));
    const run = sync.run('renameBook', { id: 'tmp_of_yesterday', title: 'a' });
    await pass();

    expect(await ended(run.done)).toBe('dependency_failed');
  });

  it('that is not created yet is waited for', async () => {
    const id = sync.newId('book');
    server.troubles.push(() => Response.json({ outcomes: [], failed: [{ seq: 1, error: { code: 'internal', detail: 'a' } }, { seq: 2, error: { code: 'unresolved_id', detail: 'b' } }] }));
    sync.run('createBook', { id, title: 'New' });
    const run = sync.run('renameBook', { id, title: 'Newer' });
    await pass();
    expect(sync.queue.state.waiting).toMatchObject([{ attempts: 1, error: { code: 'internal', message: 'a' } }, { attempts: 1, error: { code: 'unresolved_id' } }]);
    await pass(1100);

    expect(await ended(run.done)).toBeNull();
  });
});

describe('the order', () => {
  it('holds back only those linked with one that has failed', async () => {
    const failing = new Set([1]);
    server.command = ({ seq }) => (failing.has(seq) ? 'failed' : null);
    sync.run('renameBook', { id: 1, title: 'a' });
    await pass();
    sync.run('joinBooks', { ids: [1, 2] });
    sync.run('continueBook', { id: 2, after: 3 });
    sync.run('reviseBook', { id: 3 });
    sync.run('createReview', { id: sync.newId('review'), book: 1, text: 'only mentions it' });
    await pass();
    expect(server.sent()).toEqual([['1 renameBook'], ['4 reviseBook', '5 createReview']]);
    failing.clear();
    await pass(1000);

    expect(server.sent()).toEqual([['1 renameBook'], ['4 reviseBook', '5 createReview'], ['1 renameBook', '2 joinBooks', '3 continueBook']]);
  });

  it('is kept by the names of the commands without keys', async () => {
    server.command = ({ seq }) => (seq === 1 ? 'at work' : null);
    sync.run('countBooks', {});
    await pass();
    expect(sync.queue.state.waiting).toMatchObject([{ error: { code: 'at_work' } }]);
    sync.run('countBooks', {});
    sync.run('closeShop', {});
    await pass();

    expect(server.sent()).toEqual([['1 countBooks'], ['3 closeShop']]);
  });

  it('tells the server which own commands the user knew of', async () => {
    const books = await open();
    server.command = () => 'failed';
    sync.run('renameBook', { id: 1, title: 'a' });
    sync.run('reviseBook', { id: 1 });
    sync.run('joinBooks', { ids: [1, 2] });
    await pass();

    expect(server.requests.at(-1)?.commands.map(({ seen }) => seen)).toEqual([
      [{ t: 'book', k: '1', version: 1, own: [] }],
      undefined,
      [{ t: 'book', k: '1', version: 1, own: [1, 2] }, { t: 'book', k: '2', version: 1, own: [] }],
    ]);
    expect(titles(books)).toEqual(['a*', '2']);
  });
});

describe('a replaceable command', () => {
  beforeEach(async () => {
    await sync.close();
    const { commands = {} } = schema;
    sync = client({ schema: { ...schema, commands: { ...commands, renameBook: { ...commands.renameBook, replaceable: true }, continueBook: { ...commands.continueBook, replaceable: true } } } });
  });

  it('gives its place to a later one with the same keys', async () => {
    const first = sync.run('renameBook', { id: 1, title: 'a' });
    const other = sync.run('renameBook', { id: 2, title: 'b' });
    const last = sync.run('renameBook', { id: 1, title: 'c' });
    sync.run('continueBook', { id: 3, after: 1 });
    sync.run('continueBook', { id: 3, after: 2 });
    await pass();

    expect(server.sent()).toEqual([['2 renameBook', '3 renameBook', '5 continueBook']]);
    expect(await Promise.all([first, other, last].map(({ done }) => ended(done)))).toEqual([null, null, null]);
  });

  it('does not, when something stands between them or it was sent', async () => {
    server.command = () => 'failed';
    sync.run('renameBook', { id: 1, title: 'a' });
    sync.run('reviseBook', { id: 1 });
    sync.run('renameBook', { id: 1, title: 'c' });
    await pass();
    sync.run('renameBook', { id: 1, title: 'd' });

    expect(sync.queue.state.waiting.map(({ args }) => args.title)).toEqual(['a', undefined, 'c', 'd']);
  });

  it('ends as the later one ends', async () => {
    const first = sync.run('renameBook', { id: 1, title: 'a' });
    const last = sync.run('renameBook', { id: 1, title: 'c' });
    server.command = () => ({ code: 'no', detail: 'No.' });
    await pass();

    expect(await ended(first.done)).toBe('no');
    expect(sync.queue.state.rejected.map(({ id }) => id)).toEqual([last.id]);
  });
});

describe('without a connection', () => {
  it('commands wait, and are asked about before they are sent again', async () => {
    const books = await open();
    server.troubles.push(lost, lost);
    const run = sync.run('renameBook', { id: 1, title: 'Dune' });
    await pass();
    const second = sync.run('renameBook', { id: 2, title: 'Solaris' });
    await pass(1000);
    expect(sync.queue.state.waiting).toMatchObject([{ isSent: true }, { isSent: false, error: { code: 'no_connection', message: 'fetch failed' } }]);
    expect(server.requests.slice(1).map(({ path }) => path)).toEqual(['commands', 'read']);
    expect(server.requests.at(-1)).toMatchObject({ reads: {}, since: 2, waiting: [1, 2] });
    expect(titles(books)).toEqual(['Dune*', 'Solaris*']);
    await pass(2100);

    expect(server.requests.slice(3, 5).map(({ path }) => path)).toEqual(['read', 'commands']);
    expect(await Promise.all([ended(run.done), ended(second.done)])).toEqual([null, null]);
    expect(titles(books)).toEqual(['Dune', 'Solaris']);
  });

  it('a command that was done meanwhile is not sent again', async () => {
    server.troubles.push((asked) => { server.answer(asked); return lost(); });
    const run = sync.run('renameBook', { id: 1, title: 'Dune' });
    await pass(1100);

    expect(await ended(run.done)).toBeNull();
    expect(server.requests.map(({ path }) => path)).toEqual(['commands', 'read']);
  });

  it('commands are sent at once when it is back', async () => {
    await open();
    server.troubles.push(lost, lost, lost, lost);
    const run = sync.run('renameBook', { id: 1, title: 'Dune' });
    await pass(8000);
    online();
    await pass();

    expect(await ended(run.done)).toBeNull();
  });

  it('a command that was never sent can be cancelled', async () => {
    const books = await open();
    const id = sync.newId('book');
    const run = sync.run('createBook', { id, title: 'New' });
    const review = sync.run('renameBook', { id, title: 'Newer' });
    expect(await sync.queue.cancel(run.id)).toBe(true);
    expect(await Promise.all([sync.queue.cancel(run.id), sync.queue.cancel('a')])).toEqual([false, false]);

    expect(await Promise.all([ended(run.done), ended(review.done)])).toEqual(['cancelled', 'dependency_failed']);
    expect(titles(books)).toEqual(['1', '2']);
    server.troubles.push(lost);
    const late = sync.run('reviseBook', { id: 1 });
    await pass();
    expect(await sync.queue.cancel(late.id)).toBe(false);
  });

  it('a server that does not say what became of the commands is only asked', async () => {
    server.troubles.push(lost, () => Response.json({ outcomes: null, reads: {} }));
    const run = sync.run('reviseBook', { id: 1 });
    await pass(1100);

    expect(await ended(run.done)).toBeNull();
  });
});

describe('a refusal of the whole request', () => {
  it('stops everything until the user has signed in', async () => {
    server.troubles.push(problem(401, 'unauthenticated'));
    const run = sync.run('reviseBook', { id: 1 });
    await pass(30_000);
    expect(sync.queue.state.stopped).toEqual({ code: 'unauthenticated', message: 'It is unauthenticated.' });
    expect(server.requests).toHaveLength(1);
    sync.queue.resume();
    await pass();

    expect([await ended(run.done), sync.queue.state.stopped]).toEqual([null, null]);
  });

  it('is not of the commands when the protocol is another', async () => {
    server.troubles.push(problem(400, 'protocol_unsupported'));
    sync.run('reviseBook', { id: 1 });
    await pass();

    expect(sync.queue.state).toMatchObject({ waiting: [{ name: 'reviseBook' }], stopped: { code: 'protocol_unsupported' } });
  });

  it.each([[400, 'malformed'], [413, 'too_large']])('finds the one that is wrong: %s', async (status, code) => {
    const runs = [1, 2, 3].map((id) => sync.run('reviseBook', { id }));
    server.troubles.push(problem(status, code), problem(status, code), (asked) => server.answer(asked), problem(status, code));
    await pass();

    expect(server.sent()).toEqual([['1 reviseBook', '2 reviseBook', '3 reviseBook'], ['1 reviseBook', '2 reviseBook'], ['1 reviseBook'], ['2 reviseBook'], ['3 reviseBook']]);
    expect(await Promise.all(runs.map(({ done }) => ended(done)))).toEqual([null, code, null]);
  });
});

describe('the queue', () => {
  it('is told to whom it interests', async () => {
    const listener = vi.fn();
    const stop = sync.queue.subscribe(listener);
    sync.run('reviseBook', { id: 1 });
    expect(listener.mock.calls.map(([state]) => (state as { waiting: unknown[] }).waiting.length)).toEqual([0, 1]);
    stop();
    await pass();

    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('is not lost by closing the client', async () => {
    sync.run('reviseBook', { id: 1 });
    await expect(sync.close()).rejects.toThrow(new PendingCommands('There are 1 commands that are not done yet.'));
    await sync.close({ pending: 'discard' });
    await pass(1000);

    expect(server.requests).toHaveLength(0);
  });

  it('shows what was done while nobody looked', async () => {
    const books = await open();
    const other = sync.read('books', {}, { title: true });
    const stop = other.subscribe(() => undefined);
    await pass();
    stop();
    server.command = () => 'failed';
    sync.run('renameBook', { id: 1, title: 'Dune' });
    expect(other.state.data?.[0]?.title).toBe('Book 1');
    other.subscribe(() => undefined);

    expect(other.state.data?.[0]?.title).toBe('Dune');
    expect(titles(books)).toEqual(['Dune*', '2']);
  });
});
