import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { type Channel, type Client, createClient, type Listener, type Read } from '../src/index.js';
import { Server } from './server.js';
import { schema, type Shop } from './shop.js';

/** A channel in the hands of the test. */
class Radio implements Channel {
  readonly listened: string[][] = [];
  listener: Listener | null = null;
  opened = 0;

  open(listener: Listener): ReturnType<Channel['open']> {
    this.listener = listener;
    this.opened++;

    return {
      listen: (topics) => { this.listened.push([...topics]); },
      close: () => { this.listener = null; },
    };
  }
}

let server: Server;
let radio: Radio;
let isVisible: boolean;
let sync: Client<Shop>;
const pass = (ms = 10): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);
const books = (follow = true): Read<readonly { readonly title: string }[]> => sync.read('books', {}, { title: true }, { limit: 2, follow });
const SOON = 100; // the chance is nothing here

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValue(0);
  server = new Server();
  radio = new Radio();
  isVisible = true;
  sync = createClient<Shop>({ schema, channel: radio, fetch: server.fetch, surroundings: { isVisible: () => isVisible, watch: () => () => undefined } });
});

afterEach(async () => {
  await sync.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('listens to the topics of what is on the screen', async () => {
  expect(radio.opened).toBe(0);

  const stop = books().subscribe(() => undefined);
  await pass();

  expect(radio.listened).toEqual([['books']]);

  books(false).subscribe(() => undefined); // it is not to be refreshed
  stop();
  await pass(20);

  expect(radio.listened).toEqual([['books']]);
});

it('reads again by a signal, once for many', async () => {
  const read = books();
  read.subscribe(() => undefined);
  await pass();
  server.books = [{ id: 1, title: 'Another' }];
  radio.listener?.changed(['books']);
  radio.listener?.changed(['books', 'nothing of ours']);
  await pass(SOON - 1);

  expect(server.requests).toHaveLength(1);

  await pass(20);

  expect(server.requests).toHaveLength(2);
  expect(read.state.data?.map(({ title }) => title)).toEqual(['Another']);

  radio.listener?.changed(['nothing of ours']);
  await pass(1000);

  expect(server.requests).toHaveLength(2);
});

it('reads again what was changed while its answer was on the way', async () => {
  books().subscribe(() => undefined);
  await pass();
  let answer: (() => void) | undefined;
  server.troubles.push((asked) => new Promise((resolve) => { answer = () => { resolve(server.answer(asked)); }; }));
  const late = sync.read('books', { genre: 'sf' }, { title: true }, { limit: 1 });
  late.subscribe(() => undefined);
  await pass();
  radio.listener?.changed(['books']);
  await pass(5000);
  answer?.();
  await pass(SOON + 20);

  // the first read by the signal, and the late one after its answer had come
  expect(server.requests.map(({ reads }) => Object.keys(reads).length)).toEqual([1, 1, 1, 1]);
  expect(server.requests.at(-1)?.reads.p0?.args).toEqual({ genre: 'sf' });
});

it('does not hurry a server that fails', async () => {
  books().subscribe(() => undefined);
  await pass();
  server.portion = () => ({ kind: 'error', error: { code: 'internal', detail: 'It has failed.' } });
  radio.listener?.changed(['books']);
  await pass(SOON + 20);
  const { length } = server.requests;
  await pass(400);

  expect(server.requests).toHaveLength(length);
});

it('asks seldom while the signals come', async () => {
  books().subscribe(() => undefined);
  await pass();
  radio.listener?.connected();
  radio.listener?.connected();
  await pass(299_000);

  expect(server.requests).toHaveLength(1);

  await pass(2000);

  expect(server.requests).toHaveLength(2);

  radio.listener?.disconnected();
  await pass(61_000);

  expect(server.requests).toHaveLength(3);
});

it('leaves a hidden page alone', async () => {
  books().subscribe(() => undefined);
  await pass();
  isVisible = false;
  radio.listener?.changed(['books']);
  await pass(1000);

  expect(server.requests).toHaveLength(1);
});

it('keeps the connection between two screens, and not for ever', async () => {
  const stop = books().subscribe(() => undefined);
  await pass();
  stop();
  await pass(10_000);
  const again = books().subscribe(() => undefined);
  await pass(60_000);

  expect(radio.opened).toBe(1);

  again();
  await pass(10_000);
  radio.listener?.disconnected();
  radio.listener?.connected();
  radio.listener?.changed(['books']);
  await pass(19_000);

  expect(radio.listener).not.toBeNull();

  await pass(2000);

  expect(radio.listener).toBeNull();

  books().subscribe(() => undefined);
  await pass();

  expect(radio.opened).toBe(2);
  expect(radio.listened.at(-1)).toEqual(['books']);

  radio.listener?.changed(['books']);
  await sync.close();

  expect(radio.listener).toBeNull();
});

it('forgets what was heard of a topic that is not listened to any more', async () => {
  books().subscribe(() => undefined);
  await pass();
  radio.listener?.changed(['books']);
  server.portion = () => ({ kind: 'full', root: [], refs: [], mark: null, topics: ['shelf', 'others'], end: null, more: false });
  await pass(SOON + 20);

  expect(radio.listened).toEqual([['books'], ['shelf', 'others']]);

  server.portion = () => ({ kind: 'full', root: [], refs: [], mark: null, topics: ['shelf', 'books'], end: null, more: false });
  radio.listener?.changed(['shelf']);
  await pass(SOON + 20);
  const { length } = server.requests;
  await pass(1000);

  expect(radio.listened.at(-1)).toEqual(['shelf', 'books']);
  expect(server.requests).toHaveLength(length);
});
