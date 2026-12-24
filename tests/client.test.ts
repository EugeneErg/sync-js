import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Client, type ClientOptions, createClient, hasMore, type Read, ReadFailure, type ReadState, WrongRead } from '../src/index.js';
import type { AskedPortion, PortionAnswer } from '../src/protocol.js';
import { schema, type Shop } from './shop.js';
import { Server } from './server.js';

type Titles = readonly { readonly title: string }[];

let server: Server;
let isVisible: boolean;
let told: { visible: () => void; online: () => void } | null;
let sync: Client<Shop>;

const client = (options: Partial<ClientOptions<Shop>> = {}): Client<Shop> =>
  createClient<Shop>({
    schema,
    fetch: server.fetch,
    surroundings: {
      isVisible: () => isVisible,
      watch: (given) => {
        told = given;

        return () => { told = null; };
      },
    },
    ...options,
  });
const books = (limit = 2, follow = true): Read<Titles | null> => sync.read('books', {}, { title: true }, { limit, follow });
const watch = <Data>(read: Read<Data>): { states: ReadState<Data>[]; stop: () => void } => {
  const states: ReadState<Data>[] = [];

  return { states, stop: read.subscribe((state) => { states.push(state); }) };
};
const pass = (ms = 10): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);
const titles = (read: Read<Titles | null>): string[] | undefined => read.state.data?.map(({ title }) => title.replace('Book ', ''));
const problem = (status: number, code: string, headers: HeadersInit = {}) => (): Response => Response.json({ code, detail: `It is ${code}.` }, { status, headers });
const refusal = (code: string): PortionAnswer => ({ kind: 'error', error: { code, detail: `It is ${code}.` } });

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValue(0);
  server = new Server();
  isVisible = true;
  told = null;
  sync = client();
});

afterEach(async () => {
  await sync.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('a read', () => {
  it('asks for nothing until somebody looks', async () => {
    const read = books();
    read.refresh();
    await pass(100);

    expect(server.requests).toHaveLength(0);
    expect(read.state).toEqual({ data: undefined, status: 'loading', stale: false, error: null, hasMore: false });
  });

  it('tells what there is, and then what has come', async () => {
    const read = books();
    const { states } = watch(read);
    await pass();

    expect(states.map(({ status }) => status)).toEqual(['loading', 'ready']);
    expect(read.state).toEqual({ data: [{ $key: '1', $pending: false, id: 1, revision: 1, title: 'Book 1' }, { $key: '2', $pending: false, id: 2, revision: 1, title: 'Book 2' }], status: 'ready', stale: false, error: null, hasMore: true });
    expect(hasMore(read.state.data ?? [])).toBe(true);
    expect(server.requests[0]?.reads).toEqual({ p0: { name: 'books', args: {}, select: { title: true }, page: { size: 2 }, mark: null } });
    expect(server.requests[0]?.headers.get('Sync-Protocol')).toBe('1');
  });

  it('sends the keys as texts, and gives one record', async () => {
    server.portion = () => ({ kind: 'full', root: { $: 0 }, refs: [{ t: 'book', k: '1', v: { revision: 1, title: 'Dune' } }], mark: null, topics: [] });
    const read = sync.read('book', { id: 1 }, { title: true });
    watch(read);
    await pass();

    expect(server.requests[0]?.reads.p0).toEqual({ name: 'book', args: { id: '1' }, select: { title: true }, mark: null });
    expect(read.state.data).toEqual({ $key: '1', $pending: false, id: 1, revision: 1, title: 'Dune' });
    read.more();
    await pass();
    expect(server.requests).toHaveLength(1);
  });

  it('gives null when there is no such record', async () => {
    server.portion = () => ({ kind: 'full', root: null, refs: [], mark: null, topics: [] });
    const read = sync.read('book', { id: 1 }, { title: true });
    watch(read);
    await pass();

    expect([read.state.data, read.state.status]).toEqual([null, 'ready']);
  });

  it('goes together with the others, and all are shown at one moment', async () => {
    const [one, two] = [books(1), books(3)];
    const seen: unknown[] = [];
    one.subscribe(() => { seen.push([one.state.status, two.state.status]); });
    two.subscribe(() => undefined);
    await pass();

    expect(server.pages()).toEqual([[{ size: 1 }, { size: 3 }]]);
    expect(seen).toEqual([['loading', 'loading'], ['ready', 'loading']]);
    expect([titles(one), titles(two)]).toEqual([['1'], ['1', '2', '3']]);
  });

  it('says nothing when nothing has changed, and keeps the records that have not', async () => {
    const read = books(3);
    const { states } = watch(read);
    await pass();
    const before = read.state;
    read.refresh();
    await pass();

    expect(server.requests[1]?.reads.p0?.mark).toBe('m1');
    expect(read.state).toBe(before);
    expect(states).toHaveLength(2);

    server.books[1] = { id: 2, title: 'Book X' };
    read.refresh();
    await pass();

    expect(titles(read)).toEqual(['1', 'X', '3']);
    expect(read.state.data?.[0]).toBe(before.data?.[0]);
    expect(read.state.data?.[1]).not.toBe(before.data?.[1]);
  });

  it('asks once more for what was asked for during a request', async () => {
    const read = books();
    watch(read);
    await pass(5);
    read.refresh();
    let answer = (): void => undefined;
    server.troubles.push((asked) => new Promise((resolve) => { answer = () => { resolve(server.answer(asked)); }; }));
    await pass(5);
    read.refresh();
    read.refresh();
    await pass(100);
    expect(server.requests).toHaveLength(1);
    answer();
    await pass(100);

    expect(server.requests).toHaveLength(2);
  });

  it('is told to each listener until it goes', async () => {
    const read = books();
    const listener = vi.fn();
    const stops = [read.subscribe(listener), read.subscribe(listener)];
    stops[0]?.();
    stops[0]?.();
    await pass();
    expect(listener).toHaveBeenCalledTimes(3);
    stops[1]?.();
    read.refresh();
    await pass(200_000);

    expect(server.requests).toHaveLength(1);
    expect(told).toBeNull();
  });

  it('is not asked for when everybody has gone, and is when somebody has come back', async () => {
    const read = books();
    watch(read).stop();
    await pass();
    expect(server.requests).toHaveLength(0);
    watch(read).stop();
    watch(read);
    await pass();

    expect(server.requests).toHaveLength(1);
    expect(titles(read)).toEqual(['1', '2']);
  });

  it('is a mistake when the schema has no such one', () => {
    // @ts-expect-error there is no such read
    expect(() => sync.read('shops', {}, {})).toThrow(new WrongRead('There is no read "shops" in the schema.'));
  });

  it('takes no page larger than the server gives', async () => {
    watch(books(1000));
    await pass();

    expect(server.pages()).toEqual([[{ size: 200 }]]);
  });
});

describe('pages', () => {
  it('stand end to end', async () => {
    const read = books();
    read.more();
    watch(read);
    read.more();
    await pass();
    read.more();
    expect([titles(read), read.state.hasMore]).toEqual([['1', '2'], false]);
    read.more();
    await pass();
    expect([titles(read), read.state.hasMore]).toEqual([['1', '2', '3', '4'], true]);
    read.more();
    await pass();
    expect([titles(read), read.state.hasMore]).toEqual([['1', '2', '3', '4', '5'], false]);
    read.more();
    await pass();

    expect(server.pages()).toEqual([[{ size: 2 }], [{ size: 2, after: '2' }], [{ size: 2, after: '4' }]]);
  });

  it('are refreshed within their bounds, and a new record is seen in its place', async () => {
    const read = books();
    watch(read);
    await pass();
    read.more();
    await pass();
    server.books.splice(1, 0, { id: 1.5, title: 'Book 1½' });
    read.refresh();
    await pass();

    expect(server.pages(2)).toEqual([[{ size: 4, until: '2' }, { size: 2, after: '2' }]]);
    expect(titles(read)).toEqual(['1', '1½', '2', '3', '4']);
  });

  it('take what does not fit by parts, and show it when all has come', async () => {
    const read = books();
    const { states } = watch(read);
    await pass();
    read.more();
    await pass();
    server.books = [...[1, 1.1, 1.2, 1.3, 1.4, 1.5, 1.6, 1.7, 1.8, 2, 3, 4, 5].map((id) => ({ id, title: `Book ${String(id)}` }))];
    states.length = 0;
    read.refresh();
    await pass(100);

    expect(server.pages(2)).toEqual([[{ size: 4, until: '2' }, { size: 2, after: '2' }], [{ size: 4, after: '1.3', until: '2' }], [{ size: 4, after: '1.7', until: '2' }]]);
    expect(states).toHaveLength(1);
    expect(titles(read)).toEqual(['1', '1.1', '1.2', '1.3', '1.4', '1.5', '1.6', '1.7', '1.8', '2', '3', '4']);

    server.books.splice(5, 1);
    read.refresh();
    await pass();
    expect(server.pages(5)).toEqual([[{ size: 4, until: '1.3' }, { size: 4, after: '1.3', until: '1.7' }, { size: 4, after: '1.7', until: '2' }, { size: 2, after: '2' }]]);
    expect(titles(read)).toEqual(['1', '1.1', '1.2', '1.3', '1.4', '1.6', '1.7', '1.8', '2', '3', '4']);
  });

  it('are asked for again when something was wanted while they were taken by parts', async () => {
    const read = books(1);
    watch(read);
    await pass();
    read.more();
    await pass();
    server.books = [0.1, 0.2, 0.3, 1, 2].map((id) => ({ id, title: `Book ${String(id)}` }));
    read.refresh();
    await pass();
    read.refresh();
    await pass(100);

    expect(server.pages(3)).toEqual([[{ size: 2, after: '0.2', until: '1' }, { size: 1, after: '1' }], [{ size: 2, until: '0.2' }, { size: 2, after: '0.2', until: '1' }]]);
    expect(titles(read)).toEqual(['0.1', '0.2', '0.3', '1', '2']);
  });

  it('begin anew when the bounds have moved meanwhile', async () => {
    const read = books();
    watch(read);
    await pass();
    let answer = (): void => undefined;
    server.troubles.push((asked) => { const late = server.answer(asked); return new Promise((resolve) => { answer = () => { resolve(late); }; }); });
    server.books[0] = { id: 1, title: 'Book X' };
    read.refresh();
    await pass();
    read.more(); // the answer on its way was asked for without a bound
    await pass();
    answer();
    await pass();

    expect(titles(read)).toEqual(['X', '2', '3', '4']);
    expect(server.pages(1)).toEqual([[{ size: 2 }], [{ size: 2, after: '2' }], [{ size: 4, until: '2' }]]);
  });

  it('show a record that has moved where it was seen last', async () => {
    const read = books();
    watch(read);
    await pass();
    server.portion = ({ page }) => (page?.after === '2' ? { kind: 'full', root: [{ $: 0 }], refs: [{ t: 'book', k: '1', v: { revision: 2, title: 'Book 1 moved' } }], mark: null, topics: [], end: '3', more: false } : null);
    read.more();
    await pass();

    expect(titles(read)).toEqual(['2', '1 moved']);
  });
});

describe('a failure', () => {
  it('without data is an error, and passes by itself', async () => {
    server.troubles.push(() => Promise.reject(new Error('fetch failed')), () => Promise.reject(new Error('fetch failed')));
    const read = books();
    watch(read);
    await pass();
    expect(read.state).toEqual({ data: undefined, status: 'error', stale: false, error: new ReadFailure('no_connection', 'fetch failed'), hasMore: false });
    expect(read.state.error?.code).toBe('no_connection');
    await pass(999);
    expect(server.requests).toHaveLength(1);
    await pass(1);
    expect(server.requests).toHaveLength(2);
    await pass(2000);

    expect(server.requests).toHaveLength(3);
    expect([read.state.status, read.state.error]).toEqual(['ready', null]);
  });

  it('leaves the data there are', async () => {
    const read = books();
    watch(read);
    await pass();
    server.troubles.push(problem(500, 'internal'));
    read.refresh();
    await pass();

    expect([titles(read), read.state.status, read.state.stale, read.state.error?.code]).toEqual([['1', '2'], 'ready', true, 'internal']);
    await pass(1000);
    expect([read.state.stale, read.state.error]).toEqual([false, null]);
  });

  it('is waited out as long as the server says, together with what is asked for meanwhile', async () => {
    server.troubles.push(problem(503, 'slow_down', { 'Retry-After': '7' }));
    watch(books());
    await pass();
    watch(books(3));
    await pass(6000);
    expect(server.requests).toHaveLength(1);
    await pass(1100);

    expect(server.pages(1)).toEqual([[{ size: 2 }, { size: 3 }]]);
  });

  it('that will not pass is not repeated', async () => {
    server.troubles.push(problem(401, 'unauthenticated'));
    const read = books();
    watch(read);
    await pass(30_000);
    expect(server.requests).toHaveLength(1);
    expect(read.state.error).toMatchObject({ code: 'unauthenticated', message: 'It is unauthenticated.' });
    read.refresh();
    await pass();

    expect(read.state.status).toBe('ready');
  });

  it.each([
    ['is no JSON', () => new Response('<html>', { status: 404 }), 'unknown', 'The server has answered 404.'],
    ['is of somebody else', () => Response.json({ hello: 1 }), 'no_connection', 'What has answered is not the server of sync.'],
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
    ['is thrown strangely', () => Promise.reject('no'), 'no_connection', 'There is no connection.'],
  ])('is told when the answer %s', async (_, trouble, code, message) => {
    server.troubles.push(trouble);
    const read = books();
    watch(read);
    await pass();

    expect(read.state.error).toMatchObject({ code, message });
  });

  it('of one portion does not hinder the others', async () => {
    server.portion = ({ page }) => (page?.size === 3 ? { kind: 'error', error: { code: 'invalid_args', detail: 'It is wrong.', errors: [{ pointer: '/genre', code: 'type', detail: 'No.' }] } } : null);
    const [one, two] = [books(2), books(3)];
    watch(one);
    watch(two);
    await pass(30_000);

    expect(one.state.status).toBe('ready');
    expect([two.state.status, two.state.error?.violations]).toEqual(['error', [{ pointer: '/genre', code: 'type', detail: 'No.' }]]);
    expect(server.requests).toHaveLength(1);
  });

  it('of the server at one portion is repeated', async () => {
    let failures = 2;
    server.portion = () => (failures-- > 0 ? refusal('internal') : null);
    const read = books();
    watch(read);
    await pass();
    expect(read.state.error?.code).toBe('internal');
    await pass(1010);
    expect(server.requests).toHaveLength(2);
    await pass(2010);

    expect([server.requests.length, read.state.status]).toEqual([3, 'ready']);
  });

  it('is told of a portion that is not answered', async () => {
    server.troubles.push(() => Response.json({ reads: {} }));
    const read = books();
    watch(read);
    await pass();

    expect(read.state.error).toMatchObject({ code: 'internal', message: 'The server has not answered this.' });
  });

  it('takes the data away when they are not for this user any more', async () => {
    const read = books();
    watch(read);
    await pass();
    read.more();
    await pass();
    server.portion = () => refusal('denied');
    read.refresh();
    await pass(30_000);

    expect([read.state.data, read.state.status, read.state.error?.code]).toEqual([undefined, 'error', 'denied']);
    server.portion = () => null;
    read.refresh();
    await pass();
    expect(titles(read)).toEqual(['1', '2']);
  });

  it('of a request that is too large is helped by smaller ones', async () => {
    server.troubles.push(problem(413, 'too_large'), problem(413, 'too_large'));
    const reads = [books(1), books(2), books(3)];
    reads.forEach(watch);
    await pass(100);

    expect(server.pages()).toEqual([[{ size: 1 }, { size: 2 }, { size: 3 }], [{ size: 1 }, { size: 2 }], [{ size: 3 }], [{ size: 1 }], [{ size: 2 }]]);
    expect(reads.map(({ state }) => state.status)).toEqual(['ready', 'ready', 'ready']);
  });

  it('is told when even the smallest request is too large', async () => {
    server.troubles.push(problem(413, 'too_large'));
    const read = books();
    watch(read);
    await pass(100);

    expect([server.requests.length, read.state.error?.code]).toEqual([1, 'too_large']);
  });

  it('of too many records is helped by asking alone, and then by smaller pages', async () => {
    server.portion = ({ page }) => ((page?.size ?? 0) > 2 ? refusal('too_many') : null);
    const [one, two] = [books(5), books(2)];
    watch(one);
    watch(two);
    await pass(100);

    expect(server.pages()).toEqual([[{ size: 5 }, { size: 2 }], [{ size: 5 }], [{ size: 3 }], [{ size: 2 }]]);
    expect([titles(one), one.state.hasMore]).toEqual([['1', '2'], true]);
  });

  it('of too many records is told when a page cannot be smaller', async () => {
    server.portion = () => refusal('too_heavy');
    const read = books(1);
    watch(read);
    await pass(100);

    expect([server.requests.length, read.state.error?.code]).toEqual([1, 'too_heavy']);
  });

  it('of the marks is helped by asking for everything anew', async () => {
    const read = books();
    watch(read);
    await pass();
    const answers: (AskedPortion | null)[] = [];
    server.portion = (asked) => {
      answers.push(asked);

      return asked.mark === null ? null : { kind: 'delta', refs: [{ t: 'book', k: '9' }], gone: [], mark: 'm', topics: [] };
    };
    read.refresh();
    await pass(100);

    expect(answers.map((asked) => asked?.mark)).toEqual(['m1', null]);
    expect([titles(read), read.state.error]).toEqual([['1', '2'], null]);
  });

  it('is told when a whole answer contradicts itself', async () => {
    server.portion = () => ({ kind: 'full', root: [{ $: 5 }], refs: [], mark: null, topics: [] });
    const read = books();
    watch(read);
    await pass(100);

    expect([server.requests.length, read.state.error?.code]).toEqual([1, 'broken_answer']);
  });

  it('while a page is taken by parts leaves what was shown, and it can be asked for again', async () => {
    const read = books(1);
    watch(read);
    await pass();
    read.more();
    await pass();
    server.books = [0.1, 0.2, 0.3, 1, 2].map((id) => ({ id, title: `Book ${String(id)}` }));

    for (const trouble of [refusal('invalid_args'), { kind: 'full', root: { $: 7 }, refs: [], mark: null, topics: [] } as const]) {
      server.portion = ({ page }) => (page?.after === '0.2' ? trouble : null);
      read.refresh();
      await pass(100);
      expect([titles(read), read.state.stale]).toEqual([['1', '2'], true]);
    }

    server.portion = () => null;
    read.refresh();
    await pass(100);
    expect([titles(read), read.state.stale]).toEqual([['0.1', '0.2', '0.3', '1', '2'], false]);
  });

  it('of the right to see a list ends what was taken by parts', async () => {
    const read = books(1);
    watch(read);
    await pass();
    read.more();
    await pass();
    server.books = [0.1, 0.2, 0.3, 1, 2].map((id) => ({ id, title: `Book ${String(id)}` }));
    read.refresh();
    await pass();
    let answer = (): void => undefined;
    server.troubles.push((asked) => new Promise((resolve) => { answer = () => { resolve(server.answer(asked)); }; }));
    await pass();
    server.portion = () => refusal('denied');
    read.refresh();
    await pass();
    server.portion = () => null;
    answer();
    await pass();

    expect([read.state.data, read.state.error?.code]).toEqual([undefined, 'denied']);
  });

  it('or leaving while a page is taken by parts does not stop it for ever', async () => {
    const read = books(1);
    const { stop } = watch(read);
    await pass();
    read.more();
    await pass();
    server.books = [0.1, 0.2, 0.3, 1, 2].map((id) => ({ id, title: `Book ${String(id)}` }));
    read.refresh();
    await pass();
    stop();
    await pass();
    watch(read);
    await pass(100);

    expect(titles(read)).toEqual(['0.1', '0.2', '0.3', '1', '2']);
  });
});

describe('the freshness', () => {
  it('is kept every minute, while somebody may be looking', async () => {
    watch(books());
    watch(books(3, false));
    await pass();
    await pass(60_000);
    expect(server.pages()).toEqual([[{ size: 2 }, { size: 3 }], [{ size: 2 }]]);
    isVisible = false;
    await pass(120_000);
    expect(server.requests).toHaveLength(2);
    isVisible = true;
    told?.visible();
    await pass();

    expect(server.requests).toHaveLength(3);
  });

  it('is not kept for a search, nor for what is closed', async () => {
    watch(books(3, false));
    const { stop } = watch(books());
    await pass();
    stop();
    await pass(120_000);

    expect(server.requests).toHaveLength(1);
  });

  it('comes back with the connection, and not for all at one moment', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    server.troubles.push(...Array<() => Promise<Response>>(6).fill(() => Promise.reject(new Error('no'))));
    const read = books();
    watch(read);
    await pass(40_000);
    const before = server.requests.length;
    told?.online();
    await pass(2499);
    expect(server.requests).toHaveLength(before);
    await pass(11);

    expect(server.requests).toHaveLength(before + 1);
  });

  it('is not kept after the end', async () => {
    watch(books());
    await sync.close();
    await sync.close();
    await pass(200_000);

    expect(server.requests).toHaveLength(0);
  });
});

describe('a client', () => {
  it('asks where it is told, with the headers it is given', async () => {
    const fetched = vi.spyOn(globalThis, 'fetch').mockImplementation(server.fetch);
    sync = createClient<Shop>({ schema, url: 'https://api.example/sync', headers: () => Promise.resolve({ Authorization: 'Bearer a' }) });
    watch(books());
    await pass();

    expect(fetched.mock.calls[0]?.[0]).toBe('https://api.example/sync/read');
    expect(server.requests[0]?.headers.get('Authorization')).toBe('Bearer a');
  });

  it('asks its own domain when it is not told where', async () => {
    const fetched = vi.spyOn(globalThis, 'fetch').mockImplementation(server.fetch);
    sync = createClient<Shop>({ schema });
    watch(books());
    await pass();

    expect(fetched.mock.calls[0]?.[0]).toBe('/sync/read');
  });
});
