import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applied } from '../src/content.js';
import { type Client, type ClientOptions, createClient, type Effects, indexedDb, memory, type OpenStorage, PendingCommands, type Read, type Rejected, type Storage, type Tables } from '../src/index.js';
import { packed, unpacked } from '../src/packed.js';
import { Server } from './server.js';
import { schema, type Shop } from './shop.js';

type Books = Read<readonly { readonly $key: string; readonly $pending: boolean; readonly id: number; readonly title: string }[]>;

const DAY = 86_400_000;
const effects: Effects<Shop> = {
  createBook: (draft, { id, title }) => {
    draft.create('book', id, { title });
    draft.read('books').append(id);
  },
  renameBook: (draft, { id, title }) => { draft.update('book', id, { title }); },
};
let server: Server;
let device: Storage;
let clients: Client<Shop>[] = [];

const client = (options: Partial<ClientOptions<Shop>> = {}): Client<Shop> => {
  const made = createClient<Shop>({ schema, effects, fetch: server.fetch, storage: device, surroundings: { isVisible: () => true, watch: () => () => undefined }, ...options });
  clients.push(made);

  return made;
};
const pass = (ms = 20): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);
const open = async (sync: Client<Shop>, limit = 20): Promise<Books> => {
  const read: Books = sync.read('books', {}, { title: true }, { limit });
  read.subscribe(() => undefined);
  await pass(0);

  return read;
};
const titles = (read: Books): string[] | undefined => read.state.data?.map(({ title, $pending }) => title.replace('Book ', '') + ($pending ? '*' : ''));
const lost = (): Promise<Response> => Promise.reject(new Error('fetch failed'));
const offline = (times = 50): void => { server.troubles.push(...Array.from({ length: times }, () => lost)); };
const online = (): void => { server.troubles.length = 0; };
const ended = async (done: Promise<unknown>): Promise<unknown> => {
  let end: unknown = 'not yet';
  done.then((result) => { end = result; }, (error: unknown) => { end = (error as Rejected).code; });
  await pass(0);

  return end;
};
/** The page is closed at once: nothing is ended properly. */
const killed = (sync: Client<Shop>): void => {
  sync.queue.subscribe(() => undefined);
  void sync.close({ pending: 'discard' });
};
/** What the storage has. */
const rows = async (table: Parameters<Tables['all']>[0]): Promise<readonly (readonly [number | string, unknown])[]> => {
  const one = await device.open();

  return one.change((tables) => tables.all(table));
};
/** A storage whose every change passes through here. */
const watched = (change: (one: OpenStorage, work: Parameters<OpenStorage['change']>[0]) => Promise<unknown>, more: Partial<OpenStorage> = {}, under = device): Storage => ({
  open: async () => {
    const one = await under.open();

    return { isDurable: one.isDurable, change: (work) => change(one, work) as Promise<never>, alone: (work) => one.alone(work), tell: (message) => { one.tell(message); }, listen: (listener) => { one.listen(listener); }, close: () => { one.close(); }, ...more };
  },
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValue(0);
  server = new Server();
  server.books = server.books.slice(0, 2);
  device = memory();
  clients = [];
});

afterEach(async () => {
  await Promise.all(clients.map((one) => one.close({ pending: 'discard' })));
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('what was read', () => {
  it('is shown the next time before the server has answered', async () => {
    const before = client();
    await open(before);
    await pass();
    await before.close();
    const books = await open(client());

    expect(server.requests).toHaveLength(1);
    expect([titles(books), books.state.status]).toEqual([['1', '2'], 'ready']);
    await pass();
    expect(server.requests.at(-1)?.reads.p0?.mark).toBe(server.requests.length > 1 ? 'm1' : null);
  });

  it('is shown without a connection', async () => {
    const before = client();
    await open(before);
    await pass();
    await before.close();
    offline();
    const books = await open(client());
    await pass();

    expect([titles(books), books.state.stale, books.state.error?.code]).toEqual([['1', '2'], true, 'no_connection']);
  });

  it('is kept page by page', async () => {
    server.books = new Server().books.slice(0, 5);
    const before = client();
    const read = await open(before, 2);
    await pass();
    read.more();
    await pass();
    await before.close();
    const books = await open(client(), 2);

    expect([titles(books), books.state.hasMore]).toEqual([['1', '2', '3', '4'], true]);
    books.more();
    await pass();
    expect(titles(books)).toEqual(['1', '2', '3', '4', '5']);
  });

  it('is written again only when it is another', async () => {
    let writes = 0;
    const sync = client({ storage: watched((one, work) => one.change((tables) => work({ ...bound(tables), put: (table, ...given) => { writes += Number(table === 'reads'); return tables.put(table, ...given); } }))) });
    const books = await open(sync);
    await pass();
    expect(writes).toBe(1);
    server.portion = () => ({ kind: 'same', mark: 'm1' });
    books.refresh();
    await pass();
    expect(writes).toBe(1);
    server.portion = () => ({ kind: 'same', mark: 'm2' });
    books.refresh();
    await pass();

    expect(writes).toBe(2);
  });

  it('is not mixed with that of another question or of another schema', async () => {
    const before = client();
    await open(before);
    await pass();
    offline();
    const others = before.read('books', { genre: 'sf' }, { title: true }, { limit: 20 });
    others.subscribe(() => undefined);
    const newer = await open(client({ schema: { ...schema, types: { ...schema.types, extra: { key: { name: 'id', type: 'string' }, fields: {} } } } }));
    await pass();

    expect([others.state.data, newer.state.data]).toEqual([undefined, undefined]);
  });

  it('is forgotten when it is not for this user any more', async () => {
    const sync = client();
    const books = await open(sync);
    await pass();
    expect(await rows('reads')).toHaveLength(1);
    server.portion = () => ({ kind: 'error', error: { code: 'denied', detail: 'No.' } });
    books.refresh();
    await pass();

    expect([await rows('reads'), await rows('uses')]).toEqual([[], []]);
  });

  it('does not stay when nobody looks at it for long, or there is too much of it', async () => {
    const one = await device.open();
    await one.change(async (tables) => {
      for (let number = 0; number < 205; number++) {
        await tables.put('uses', `r${String(number)}`, Date.now() - number);
        await tables.put('reads', `r${String(number)}`, []);
      }

      await tables.put('uses', 'r0', Date.now() - 31 * DAY);
    });
    client();
    await pass(0);
    const left = (await rows('reads')).map(([key]) => key);

    expect([left.length, left.includes('r0'), left.includes('r1'), left.includes('r200'), left.includes('r201')]).toEqual([200, false, true, true, false]);
  });

  it('is had whatever happens to the storage', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let isBroken = false;
    const books = await open(client({ storage: watched((one, work) => (isBroken ? Promise.reject(new Error('The disk is full.')) : one.change(work))) }));
    isBroken = true;
    await pass();

    expect(titles(books)).toEqual(['1', '2']);
    expect(warn).toHaveBeenCalled();
  });

  it('of a record that is not created yet is not kept', async () => {
    const sync = client();
    const id = sync.newId('book');
    sync.read('book', { id: id as unknown as number }, { title: true }).subscribe(() => undefined);
    await pass();

    expect(await rows('reads')).toEqual([]);
  });

  it('comes back exactly as it was', () => {
    const content = applied(null, {
      kind: 'full',
      root: [{ $: 0 }],
      refs: [{ t: 'book', k: '1', v: { author: { $: 1 }, extra: { $$: 1, $$$: [{ a: null }] }, list: [1, { $$: { b: 2 } }], price: { amount: '1', $$: 5 } }, x: ['cost'] }, { t: 'author', k: '7', v: { name: 'Herbert' } }],
      mark: 'm',
      topics: ['a'],
      end: 'e',
      more: true,
    });

    expect(unpacked(JSON.parse(JSON.stringify(packed(content))) as ReturnType<typeof packed>)).toEqual(content);
  });
});

/** The tables whose functions may be taken apart. */
function bound(tables: Tables): Tables {
  return { get: (...given) => tables.get(...given), all: (...given) => tables.all(...given), put: (...given) => tables.put(...given), delete: (...given) => tables.delete(...given), clear: (...given) => tables.clear(...given) };
}

describe('the commands', () => {
  it('are done after the page was closed, and are seen at once', async () => {
    const before = client();
    await open(before);
    await pass();
    offline();
    const id = before.newId('book');
    const run = before.run('createBook', { id, title: 'Dune' });
    before.run('renameBook', { id, title: 'Dune Messiah' });
    await run.saved;
    killed(before);
    await pass(0);
    const sync = client();
    const books = await open(sync);
    expect(titles(books)).toEqual(['1', '2', 'Dune Messiah*']);
    expect(sync.queue.state.waiting.map(({ name, args }) => [name, args])).toEqual([['createBook', { id, title: 'Dune' }], ['renameBook', { id, title: 'Dune Messiah' }]]);
    online();
    await pass(3000);

    expect(titles(books)).toEqual(['1', '2', 'Dune Messiah']);
    expect(books.state.data?.at(-1)?.$key).toBe(id);
    expect(server.called).toEqual(['createBook', 'renameBook']);
    expect(server.requests.filter(({ path }) => path === 'commands').at(-1)?.commands[1]).toMatchObject({ seq: 2, seen: [{ own: [1] }] });
  });

  it('that were done are not taken back by older data', async () => {
    const before = client();
    await open(before);
    await pass();
    const run = before.run('renameBook', { id: 1, title: 'Dune' });
    offline();
    server.troubles.unshift((asked) => server.answer(asked));
    await pass();
    expect(await ended(run.done)).toBeNull();
    killed(before);
    const sync = client();
    const books = await open(sync);

    expect([titles(books), sync.queue.state.waiting]).toEqual([['Dune*', '2'], []]);
  });

  it('that were refused are told of until the user knows', async () => {
    const before = client();
    server.command = () => ({ code: 'title_taken', detail: 'It is taken.' });
    const run = before.run('renameBook', { id: 1, title: 'Dune' });
    await pass();
    await before.close();
    const sync = client();
    await pass();
    expect(sync.queue.state.rejected).toMatchObject([{ id: run.id, name: 'renameBook', reason: { code: 'title_taken', message: 'It is taken.' } }]);
    sync.queue.dismiss(run.id);
    sync.queue.dismiss(run.id);
    await pass();

    expect([sync.queue.state.rejected, await rows('commands')]).toEqual([[], []]);
  });

  it('are forgotten when the server has forgotten them', async () => {
    const before = client();
    before.run('renameBook', { id: 1, title: 'Dune' });
    await pass();
    expect(await rows('commands')).toHaveLength(1);
    await before.close();
    vi.setSystemTime(Date.now() + 31 * DAY);
    client();
    await pass();

    expect(await rows('commands')).toEqual([]);
  });

  it('are not sent again when nobody remembers whether they were done', async () => {
    const before = client();
    offline();
    before.run('renameBook', { id: 1, title: 'Dune' });
    await pass();
    before.run('renameBook', { id: 2, title: 'never sent' });
    await pass(0);
    killed(before);
    online();
    vi.setSystemTime(Date.now() + 31 * DAY);
    const sync = client();
    await pass(3000);

    expect(sync.queue.state).toMatchObject({ waiting: [], rejected: [{ args: { title: 'Dune' }, reason: { code: 'unknown' } }] });
    expect(server.called).toEqual(['renameBook']);
  });

  it('of an older front are sent as they are', async () => {
    const before = client();
    offline();
    await before.run('countBooks').saved;
    killed(before);
    online();
    server.command = () => ({ code: 'unknown_command', detail: 'There is no such one.' });
    const sync = client({ schema: { ...schema, commands: {} } });
    await pass(3000);

    expect(sync.queue.state.rejected).toMatchObject([{ name: 'countBooks', reason: { code: 'unknown_command' } }]);
    const { protocol, types, reads, limits } = schema;
    await client({ schema: { protocol, types, reads, limits } }).close();
  });
});

describe('two windows', () => {
  it('have one queue and one numbering', async () => {
    const [one, two] = [client(), client()];
    const [left, right] = [await open(one), await open(two)];
    await pass();
    const id = one.newId('book');
    one.run('createBook', { id, title: 'Dune' });
    await pass(0);
    expect([titles(left), titles(right)]).toEqual([['1', '2', 'Dune*'], ['1', '2', 'Dune*']]);
    const run = two.run('renameBook', { id, title: 'Dune Messiah' });
    await pass(0);
    expect(titles(left)).toEqual(['1', '2', 'Dune Messiah*']);
    await pass(2000);

    expect(await ended(run.done)).toBeNull();
    expect([titles(left), titles(right)]).toEqual([['1', '2', 'Dune Messiah'], ['1', '2', 'Dune Messiah']]);
    expect(server.called).toEqual(['createBook', 'renameBook']);
    expect(new Set(server.requests.filter(({ path }) => path === 'commands').flatMap(({ commands }) => commands.map(({ seq, name }) => `${String(seq)} ${name}`)))).toEqual(new Set(['1 createBook', '2 renameBook']));
  });

  it('learn from each other what has become of a command', async () => {
    const [one, two] = [client(), client()];
    await pass();
    server.command = ({ name }) => (name === 'renameBook' ? { code: 'no', detail: 'No.' } : null);
    const runs = [one.run('countBooks'), one.run('renameBook', { id: 1, title: 'a' })];
    await pass();
    expect(await Promise.all(runs.map(({ done }) => ended(done)))).toEqual([2, 'no']);
    expect(two.queue.state).toMatchObject({ waiting: [], rejected: [{ name: 'renameBook' }] });
    two.queue.dismiss(runs[1]?.id ?? '');
    await pass();

    expect(one.queue.state.rejected).toEqual([]);
  });

  it('do not send at one time', async () => {
    const [one, two] = [client(), client()];
    await pass();
    let answer = (): void => undefined;
    server.troubles.push((asked) => new Promise((resolve) => { answer = () => { resolve(server.answer(asked)); }; }));
    one.run('reviseBook', { id: 1 });
    await pass();
    two.run('reviseBook', { id: 2 });
    await pass(500);
    expect(server.sent()).toEqual([['1 reviseBook']]);
    answer();
    await pass(1000);

    expect(server.sent()).toEqual([['1 reviseBook'], ['2 reviseBook']]);
  });

  it('take back a command of each other, until it is sent', async () => {
    const [one, two] = [client(), client()];
    const books = await open(one);
    await pass();
    offline();
    const [first, second] = [one.run('renameBook', { id: 1, title: 'a' }), one.run('reviseBook', { id: 1 })];
    await pass();
    const free = one.run('renameBook', { id: 2, title: 'b' });
    await pass(0);
    expect([await two.queue.cancel(first.id), await two.queue.cancel(free.id)]).toEqual([false, true]);
    await pass(0);

    expect(await Promise.all([first, second, free].map(({ done }) => ended(done)))).toEqual(['not yet', 'not yet', 'cancelled']);
    expect(titles(books)).toEqual(['a*', '2']);
  });

  it('one of them sends what the other had no time to', async () => {
    const [one, two] = [client(), client()];
    await pass();
    await one.run('countBooks').saved;
    killed(one);
    await pass(2000);

    expect(two.queue.state.waiting).toEqual([]);
    expect(server.called).toEqual(['countBooks']);
  });

  it('do not take the place of what the other has sent', async () => {
    const { commands = {} } = schema;
    const replaceable = { ...schema, commands: { ...commands, renameBook: { ...commands.renameBook, replaceable: true } } };
    const [one, two] = [client({ schema: replaceable }), client({ schema: replaceable })];
    await pass();
    const first = one.run('renameBook', { id: 1, title: 'a' });
    await first.saved;
    const heard = one.queue.state.waiting.length;
    await pass(9);
    server.command = () => 'failed';
    const later = vi.waitFor(() => { expect(server.sent()).toHaveLength(1); });
    await pass(1);
    two.run('renameBook', { id: 1, title: 'b' });
    await later;
    await pass(100);

    expect(heard).toBe(1);
    expect(one.queue.state.waiting.map(({ args }) => args.title)).toEqual(two.queue.state.waiting.map(({ args }) => args.title));
    expect(one.queue.state.waiting.map(({ args }) => args.title)).toEqual(['a', 'b']);
  });
});

describe('the end', () => {
  it('with a storage that stays needs no permission, and waits until all is written', async () => {
    let writes = 0;
    device = watched(async (one, work) => { const done = await one.change(work); writes++; return done; }, { isDurable: true });
    const sync = client();
    await pass(0);
    const at = writes;
    const run = sync.run('countBooks');
    await sync.close();
    expect(await ended(run.saved)).toBeUndefined();

    expect(writes).toBe(at + 1);
    clients = [];
  });

  it('leaves nothing of the user when he signs out', async () => {
    const storage = watched((one, work) => one.change(work), { isDurable: true });
    const [one, two] = [client({ storage }), client({ storage })];
    const books = await open(two);
    await pass();
    offline();
    one.run('countBooks');
    await pass(0);
    await expect(one.close({ data: 'forget' })).rejects.toThrow(PendingCommands);
    await one.close({ data: 'forget', pending: 'discard' });
    await pass(0);
    expect(two.queue.state.stopped?.code).toBe('forgotten');
    const run = two.run('countBooks');
    books.refresh();
    online();
    await pass(3000);

    expect(await ended(run.done)).toBe('not_saved');
    const left = await storage.open();
    expect(await left.change(async (tables) => [await tables.all('meta'), await tables.all('commands'), await tables.all('reads')])).toEqual([[], [], []]);
    expect(server.called).toEqual([]);
  });
});

describe('a storage that fails', () => {
  beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => undefined); });

  it.each<[string, Storage]>([
    ['is not there', { open: () => { throw new Error('no'); } }],
    ['is not opened', { open: () => Promise.reject(new Error('no')) }],
  ])('and %s, does not hinder the work', async (_, storage) => {
    const sync = client({ storage });
    const books = await open(sync);
    const run = sync.run('countBooks');
    await pass();

    expect([titles(books), await ended(run.done)]).toEqual([['1', '2'], 2]);
  });

  it('gives up what was read for the sake of a command', async () => {
    let failures = 0;
    const sync = client({ storage: watched((one, work) => (failures-- > 0 ? Promise.reject(new Error('The disk is full.')) : one.change(work))) });
    await open(sync);
    await pass();
    expect(await rows('reads')).toHaveLength(1);
    failures = 1;
    const run = sync.run('countBooks');
    await run.saved;

    expect([await rows('reads'), (await rows('commands')).length]).toEqual([[], 1]);
  });

  it('refuses a command that it cannot keep', async () => {
    let isBroken = false;
    const { commands = {} } = schema;
    const sync = client({ schema: { ...schema, commands: { ...commands, renameBook: { ...commands.renameBook, replaceable: true } } }, storage: watched((one, work) => (isBroken ? Promise.reject(new Error('The disk is full.')) : one.change(work))) });
    const books = await open(sync);
    await pass();
    const first = sync.run('renameBook', { id: 1, title: 'a' });
    await first.saved;
    isBroken = true;
    const run = sync.run('renameBook', { id: 1, title: 'b' });
    expect(titles(books)).toEqual(['b*', '2']);
    expect(await ended(run.saved)).toBe('not_saved');
    expect(await sync.queue.cancel(run.id)).toBe(false);
    expect(await sync.queue.cancel(first.id)).toBe(false);

    expect(titles(books)).toEqual(['a*', '2']);
    expect(sync.queue.state.rejected).toMatchObject([{ reason: { message: 'The device could not keep the command: Error: The disk is full.' } }]);
    sync.queue.dismiss(run.id);
    await pass();
    expect(await ended(first.done)).toBeNull(); // sent, though it could not be marked
  });

  it('that lets nobody work alone is asked again', async () => {
    let isBroken = true;
    const sync = client({ storage: watched((one, work) => one.change(work), { alone: (work) => (isBroken ? Promise.reject(new Error('no')) : work().then(() => true)) }) });
    const run = sync.run('countBooks');
    await pass();
    expect(await ended(run.done)).toBe('not yet');
    isBroken = false;
    await pass(1000);

    expect(await ended(run.done)).toBe(2);
  });
});

describe('while the storage is slow', () => {
  let gate: Promise<void>;
  let release: () => void;
  let failures: number;
  const hold = (): void => { gate = new Promise((done) => { release = done; }); };
  let sync: Client<Shop>;

  beforeEach(async () => {
    gate = Promise.resolve();
    failures = 0;
    sync = client({
      storage: watched(async (one, work) => {
        if (failures > 0) {
          failures--;
          throw new Error('The disk is full.');
        }

        const result = await one.change(work);
        await gate;

        return result;
      }),
    });
    await pass(0);
  });

  it('a command may be refused and dismissed before it has a number', async () => {
    let answer = (): void => undefined;
    server.command = ({ name }) => (name === 'createBook' ? { code: 'no', detail: 'No.' } : null);
    server.troubles.push((asked) => new Promise((resolve) => { answer = () => { resolve(server.answer(asked)); }; }));
    const id = sync.newId('book');
    sync.run('createBook', { id, title: 'a' });
    await pass();
    hold();
    const runs = ['b', 'c'].map((title) => sync.run('renameBook', { id, title }));
    answer();
    await pass(0);
    expect(await Promise.all(runs.map(({ done }) => ended(done)))).toEqual(['dependency_failed', 'dependency_failed']);
    sync.queue.dismiss(runs[0]?.id ?? '');
    release();
    await pass();

    expect(sync.queue.state.rejected.map(({ args }) => args.title)).toEqual(['a', 'c']);
    expect((await rows('commands')).map(([seq, one]) => [seq, (one as { outcome: { status: string } }).outcome.status])).toEqual([[1, 'rejected'], [3, 'rejected']]);
    expect(server.sent()).toEqual([['1 createBook']]);
  });

  it('a command may be refused, and then could not be kept', async () => {
    const id = sync.newId('book');
    const creator = sync.run('createBook', { id, title: 'a' });
    await creator.saved;
    hold();
    sync.run('countBooks'); // the next ones wait for it
    const cancelled = sync.queue.cancel(creator.id);
    await pass(0);
    const run = sync.run('renameBook', { id, title: 'b' });
    failures = 3;
    release();
    await cancelled;
    await pass(0);

    expect(await ended(run.done)).toBe('not_saved');
  });

  it('what was dismissed does not come back', async () => {
    server.command = () => ({ code: 'no', detail: 'No.' });
    const run = sync.run('countBooks');
    await pass();
    hold();
    (await device.open()).tell({ changed: [1] });
    await pass(0);
    sync.queue.dismiss(run.id);
    release();
    await pass(0);

    expect([sync.queue.state.rejected, await rows('commands')]).toEqual([[], []]);
  });

  it('data are asked for without waiting for a command to be written', async () => {
    const books = await open(sync);
    await pass();
    hold();
    sync.run('renameBook', { id: 1, title: 'a' });
    books.refresh();
    await pass();
    expect(server.requests.at(-1)).toMatchObject({ path: 'read', since: 0, waiting: [] });
    expect(titles(books)).toEqual(['a*', '2']);
    release();
    await pass(100);

    expect(titles(books)).toEqual(['a', '2']);
  });

  it('one that was not kept is not told of by the next', async () => {
    failures = 2;
    const { id } = sync.run('renameBook', { id: 1, title: 'a' });
    sync.run('renameBook', { id: 1, title: 'b' });
    expect(await sync.queue.cancel(id)).toBe(false);
    await pass();

    expect(server.requests[0]?.commands).toMatchObject([{ seq: 1, args: { title: 'b' }, seen: [{ own: [] }] }]);
  });

  it('one refused meanwhile keeps its reason', async () => {
    let answer = (): void => undefined;
    server.command = () => ({ code: 'no', detail: 'No.' });
    server.troubles.push((asked) => new Promise((resolve) => { answer = () => { resolve(server.answer(asked)); }; }));
    const id = sync.newId('book');
    sync.run('createBook', { id, title: 'a' });
    await pass();
    hold();
    sync.run('countBooks');
    const run = sync.run('renameBook', { id, title: 'b' });
    await pass(0);
    answer();
    await pass(0);
    failures = 9;
    release();
    await pass(0);

    expect(await ended(run.done)).toBe('dependency_failed');
  });
});

describe('a storage that was cleared by somebody else', () => {
  const cleared = async (): Promise<void> => {
    const one = await device.open();
    await one.change((tables) => tables.clear('meta'));
  };

  it('is given nothing, and nothing of it is sent', async () => {
    const sync = client();
    const books = await open(sync);
    await sync.run('countBooks').saved;
    await cleared();
    await pass();

    expect(sync.queue.state.stopped).toEqual({ code: 'forgotten', message: 'The storage was cleared.' });
    expect(titles(books)).toEqual(['1', '2']);
    expect([await rows('reads'), server.called]).toEqual([[], []]);
  });

  it('is not listened to when it tells nonsense', async () => {
    const sync = client();
    await pass(0);
    (await device.open()).tell({ changed: [7] });
    await pass(0);

    expect(sync.queue.state).toEqual({ waiting: [], rejected: [], stopped: null });
  });
});

it('the order of the arguments does not matter', async () => {
  const before = client();
  const args = [{ a: 1, genre: 'sf' }, { genre: 'sf', a: 1 }, { a: 2, genre: 'sf' }] as unknown as { genre: string }[];
  const read = (sync: Client<Shop>, number: number): Read<unknown> => {
    const one = sync.read('books', args[number] ?? {}, { title: true });
    one.subscribe(() => undefined);

    return one;
  };
  read(before, 0);
  await pass();
  offline();
  const sync = client();
  const [same, other] = [read(sync, 1), read(sync, 2)];
  await pass(0);

  expect([same.state.status, other.state.status]).toEqual(['ready', 'loading']);
});

it('two windows may learn of one end, each by itself', async () => {
  const one = client({ storage: watched((storage, work) => storage.change(work), { listen: () => undefined }) });
  const left = await open(one);
  await pass();
  server.troubles.push((asked) => { server.answer(asked); return lost(); });
  const run = one.run('renameBook', { id: 1, title: 'a' });
  await pass();
  const two = client();
  const right = await open(two);
  await pass();
  expect([titles(right), two.queue.state.waiting, one.queue.state.waiting.length]).toEqual([['a', '2'], [], 1]);
  await pass(1100);

  expect(await ended(run.done)).toBeNull();
  expect(titles(left)).toEqual(['a', '2']);
  expect(server.called).toEqual(['renameBook']);
});

it('all of it works over the storage of a browser', async () => {
  vi.useRealTimers();
  device = indexedDb({ account: 'anna' });
  const before = client();
  const seen = before.read('books', {}, { title: true }, { limit: 20 });
  seen.subscribe(() => undefined);
  await vi.waitFor(() => { expect(seen.state.status).toBe('ready'); });
  offline(1);
  await before.run('renameBook', { id: 1, title: 'Dune' }).saved;
  await before.close();
  const sync = client();
  const books: Books = sync.read('books', {}, { title: true }, { limit: 20 });
  const states: unknown[] = [];
  books.subscribe(() => { states.push(titles(books)); });
  await vi.waitFor(() => { expect(titles(books)).toEqual(['Dune', '2']); }, 5000);

  expect(states).toContainEqual(['Dune*', '2']);
  await sync.close({ data: 'forget' });
}, 10_000);
