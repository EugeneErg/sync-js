import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Client, createClient, type ClientOptions, indexedDb, memory, type OpenStorage, type Rejected, type Run, type Schema, type Storage } from '../src/index.js';
import { typescript } from '../src/typescript.js';
import { Tus } from './tus.js';

const text = { type: 'string' };
const schema: Schema = {
  protocol: 1,
  types: { ad: { key: { name: 'id', type: 'integer' }, fields: {} } },
  reads: {},
  commands: {
    addPhoto: { args: { properties: { ad: text, photo: { ...text, description: 'The picture.' }, others: { type: ['array', 'null'], items: text } }, required: ['ad'] }, keys: { ad: { keyOf: 'ad' } }, files: ['photo', 'others'] },
    renameAd: { args: { properties: { ad: text }, required: ['ad'] }, keys: { ad: { keyOf: 'ad' } } },
  },
  limits: { page: 200 },
};
const LARGE = 'x'.repeat(2_000_000);

let server: Tus;
let sync: Client;
let number = 0;
const clients: Client[] = [];

const client = (options: Partial<ClientOptions> = {}): Client => {
  const one = createClient({ schema, fetch: server.fetch, headers: () => ({ Authorization: 'Bearer anna' }), surroundings: { isVisible: () => true, watch: () => () => undefined }, ...options });
  clients.push(one);

  return one;
};
const pass = async (ms = 50): Promise<void> => {
  // the work with blobs goes past the timers of the test
  for (let time = 0; time < 40; time++) {
    await vi.advanceTimersByTimeAsync(ms / 40);
    await new Promise((done) => { setImmediate(done); });
  }
};
const add = (file: string, one = sync, ad = 1): Run<unknown> => one.run('addPhoto', { ad, photo: file } as never);
const ended = async (done: Promise<unknown>): Promise<unknown> => {
  let end: unknown = 'not yet';
  done.then((result) => { end = result; }, (error: unknown) => { end = (error as Rejected).code; });
  await vi.advanceTimersByTimeAsync(0);

  return end;
};
const lost = (): Promise<Response> => Promise.reject(new Error('fetch failed'));
const refused = (status: number, detail?: string) => (): Response => (detail === undefined ? new Response(null, { status }) : Response.json({ status, detail }, { status }));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.spyOn(Math, 'random').mockReturnValue(0);
  server = new Tus();
  sync = client();
});

afterEach(async () => {
  await Promise.all(clients.splice(0).map((one) => one.close({ pending: 'discard' })));
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('a file', () => {
  it('goes by itself, and the command after it', async () => {
    const name = sync.file(new Blob(['meow']));
    expect(name).toMatch(/^file_[\w-]{22}$/);
    const run = add(name);
    expect(sync.queue.state.waiting).toEqual([{ id: run.id, name: 'addPhoto', args: { ad: 1, photo: name }, isSent: false, attempts: 0, error: null, upload: { sent: 0, size: 4 } }]);
    await pass();

    expect(await ended(run.done)).toBeNull();
    expect([server.asked, server.contents(), server.done]).toEqual([['POST 4'], ['meow'], [[name]]]);
    expect(Object.fromEntries(['Authorization', 'Tus-Resumable', 'Upload-Length', 'Upload-Metadata', 'Content-Type'].map((header) => [header, server.headers[0]?.get(header)]))).toEqual({
      'Authorization': 'Bearer anna', 'Tus-Resumable': '1.0.0', 'Upload-Length': '4', 'Upload-Metadata': `name ${btoa(name)}`, 'Content-Type': 'application/offset+octet-stream',
    });
  });

  it('that is large goes by pieces, and the program sees how much is there', async () => {
    const seen: unknown[] = [];
    sync.queue.subscribe(({ waiting }) => { seen.push(waiting[0]?.upload?.sent); });
    add(sync.file(new Blob([LARGE])));
    await pass();

    expect(server.asked).toEqual(['POST 900000', 'PATCH 900000', 'PATCH 200000']);
    expect(server.contents()).toEqual([LARGE]);
    expect([...new Set(seen)]).toEqual([undefined, 0, 900_000, 1_800_000, 2_000_000]);
  });

  it('that is empty is a file too', async () => {
    const run = add(sync.file(new Blob([])));
    await pass();

    expect([await ended(run.done), server.asked]).toEqual([null, ['POST 0']]);
  });

  it('goes on from where it broke', async () => {
    server.troubles.push(() => null, () => null, lost, lost);
    const run = add(sync.file(new Blob([LARGE])));
    await pass();
    expect(server.asked).toEqual(['POST 900000', 'PATCH 900000', 'PATCH 200000']);
    expect(sync.queue.state.waiting).toMatchObject([{ error: { code: 'no_connection' }, upload: { sent: 1_800_000, size: 2_000_000 } }]);
    await pass(1000);
    expect(server.asked.slice(3)).toEqual(['POST 0']);
    await pass(1900);
    expect(server.asked).toHaveLength(4);
    await pass(200);

    expect(server.asked.slice(4)).toEqual(['POST 0', 'PATCH 200000']);
    expect(server.contents()).toEqual([LARGE]);
    expect(await ended(run.done)).toBeNull();
  });

  it('goes at once when the program is told so', async () => {
    server.troubles.push(lost);
    const run = add(sync.file(new Blob(['meow'])));
    await pass();
    sync.queue.resume();
    await pass();

    expect(await ended(run.done)).toBeNull();
  });

  it('waits as long as the server says', async () => {
    server.troubles.push(() => new Response(null, { status: 429, headers: { 'Retry-After': '10' } }));
    const run = add(sync.file(new Blob(['meow'])));
    await pass(9900);
    expect(server.asked).toHaveLength(1);
    await pass(200);

    expect([await ended(run.done), server.contents()]).toEqual([null, ['meow']]);
  });

  it('does not hold the commands that need none', async () => {
    let answer: (response: Response) => void = () => undefined;
    server.troubles.push(() => new Promise((done) => { answer = done; }));
    const photo = add(sync.file(new Blob(['meow'])));
    const linked = sync.run('renameAd', { ad: 1 } as never);
    const other = sync.run('renameAd', { ad: 2 } as never);
    await pass();
    expect([await ended(photo.done), await ended(linked.done), await ended(other.done)]).toEqual(['not yet', 'not yet', null]);
    expect(sync.queue.state.waiting.map(({ upload }) => upload)).toEqual([{ sent: 0, size: 4 }, undefined]);
    answer(new Response(null, { status: 503 }));
    await pass(1100);

    expect([await ended(photo.done), await ended(linked.done)]).toEqual([null, null]);
  });

  it('may be there before the other commands are answered', async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((done) => { release = done; });
    let isFirst = true;
    const slow = client({
      fetch: async (url, init) => {
        if ((url as string).endsWith('/commands') && isFirst) {
          isFirst = false;
          await held;
        }

        return server.fetch(url, init);
      },
    });
    const other = slow.run('renameAd', { ad: 2 } as never);
    await pass();
    const photo = add(slow.file(new Blob(['meow'])), slow);
    await pass();
    expect([server.contents(), await ended(other.done), await ended(photo.done)]).toEqual([['meow'], 'not yet', 'not yet']);
    release();
    await pass();

    expect([await ended(other.done), await ended(photo.done)]).toEqual([null, null]);
  });

  it('is one of several, and a command waits for all of them', async () => {
    const [one, two, three] = ['1', '2', '3'].map((content) => sync.file(new Blob([content]))) as [string, string, string];
    sync.run('addPhoto', { ad: 1, photo: one, others: [two, three] } as never);
    sync.run('addPhoto', { ad: 2, others: null } as never);
    await pass();

    expect(server.contents()).toEqual(['1', '2', '3']);
    expect(server.done).toEqual([[], [one, two, three]]);
  });

  it('is given to be shown before it is there', async () => {
    const name = sync.file(new Blob(['meow'], { type: 'image/png' }));
    const blob = await sync.blob(name);

    expect([await blob?.text(), blob?.type]).toEqual(['meow', 'image/png']);
    add(name);
    await pass();
    expect(await sync.blob(name)).toBeNull();
    expect(await sync.blob('file_other')).toBeNull();
  });

  it('stays while another command needs it, or the user has not seen the refusal', async () => {
    const name = sync.file(new Blob(['meow']));
    server.troubles.push(refused(413, 'Up to 3 bytes.'));
    server.troubles.push(refused(413, 'Up to 3 bytes.'));
    const [one, two] = [add(name), add(name, sync, 2)];
    await pass();
    expect([await ended(one.done), await ended(two.done)]).toEqual(['file_too_large', 'file_too_large']);
    expect(sync.queue.state.rejected[0]?.reason.message).toBe('Up to 3 bytes.');

    sync.queue.dismiss(one.id);
    await pass();
    expect(await sync.blob(name)).not.toBeNull();
    sync.queue.dismiss(two.id);
    await pass();
    expect(await sync.blob(name)).toBeNull();
  });

  it('of a cancelled command goes no further', async () => {
    const run = add(sync.file(new Blob([LARGE])));
    server.troubles.push(() => sync.queue.cancel(run.id).then(() => null));
    await pass();

    expect(await ended(run.done)).toBe('cancelled');
    expect(server.asked).toEqual(['POST 900000']);
  });
});

describe('a server', () => {
  it('that takes no large pieces gets smaller ones', async () => {
    server.largest = 300_000;
    const run = add(sync.file(new Blob(['x'.repeat(500_000)])));
    await pass();

    expect(server.asked).toEqual(['POST 500000', 'POST 0', 'PATCH 450000', 'PATCH 225000', 'PATCH 225000', 'PATCH 50000']);
    expect(await ended(run.done)).toBeNull();
  });

  it('that takes not even the smallest ones refuses the file', async () => {
    server.largest = 1000;
    const run = add(sync.file(new Blob([LARGE])));
    await pass();

    expect(server.asked).toEqual(['POST 900000', 'POST 0', 'PATCH 450000', 'PATCH 225000', 'PATCH 112500', 'PATCH 56250']);
    expect(await ended(run.done)).toBe('file_too_large');
  });

  it('that has forgotten a file on its way gets it from the beginning', async () => {
    server.troubles.push(() => null, () => { server.files.clear(); return null; });
    const run = add(sync.file(new Blob([LARGE])));
    await pass();

    expect(server.asked).toEqual(['POST 900000', 'PATCH 900000', 'POST 0', 'PATCH 900000', 'PATCH 900000', 'PATCH 200000']);
    expect([await ended(run.done), server.contents()]).toEqual([null, [LARGE]]);
  });

  it('that forgets it again and again is left alone for a while', async () => {
    const forget = (method: string): Response | null => (method === 'PATCH' ? new Response(null, { status: 409 }) : null);
    server.troubles.push(forget, forget, forget, forget, forget, forget);
    const run = add(sync.file(new Blob([LARGE])));
    await pass();
    expect(server.asked.filter((asked) => asked.startsWith('PATCH'))).toHaveLength(3);
    expect(await ended(run.done)).toBe('not yet');
    await pass(1100);

    expect(await ended(run.done)).toBeNull();
  });

  it('that takes nothing of a piece is not asked without an end', async () => {
    server.troubles.push(() => null, () => new Response(null, { status: 204 }));
    add(sync.file(new Blob([LARGE])));
    await pass();

    expect(server.asked).toEqual(['POST 900000', 'PATCH 900000']);
    expect(sync.queue.state.waiting[0]?.error).toEqual({ code: 'no_connection', message: 'The server has taken nothing of the file.' });
  });

  it('that has lost the file before the command gets it again', async () => {
    const name = sync.file(new Blob(['meow']));
    let isLost = false;
    server.command = () => {
      if (!isLost) {
        isLost = true;
        server.files.clear();
      }

      return null;
    };
    const run = add(name);
    await pass();
    expect(sync.queue.state.waiting).toMatchObject([{ isSent: true, error: { code: 'file_missing' } }]);
    await pass(1100);

    expect([await ended(run.done), server.contents(), server.asked]).toEqual([null, ['meow'], ['POST 4', 'POST 0', 'PATCH 4']]);
  });

  it.each([[400, 'file_refused'], [415, 'file_refused'], [413, 'file_too_large']])('refuses a file by %i', async (status, code) => {
    server.troubles.push(refused(status), refused(status));
    const run = add(sync.file(new Blob(['meow'])));
    await pass();

    expect(await ended(run.done)).toBe(code);
  });

  it.each([[401], [403], [404]])('that answers %i stops the queue, and nothing is lost', async (status) => {
    server.troubles.push(refused(status, 'Sign in.'));
    const run = add(sync.file(new Blob(['meow'])));
    await pass(5000);
    expect(sync.queue.state.stopped).toEqual({ code: 'unknown', message: 'Sign in.' });
    expect(server.asked).toHaveLength(1);
    sync.queue.resume();
    await pass();

    expect(await ended(run.done)).toBeNull();
  });

  it('that takes no files at all is not the one', async () => {
    server.troubles.push(() => new Response('<h1>Welcome</h1>'));
    add(sync.file(new Blob(['meow'])));
    await pass();

    expect(sync.queue.state.waiting[0]?.error).toEqual({ code: 'no_connection', message: 'What has answered takes no files.' });
  });

  it.each([
    [{ url: '/api/sync' }, '/api/files'],
    [{ url: 'https://api.example/sync' }, 'https://api.example/files'],
    [{ files: 'https://files.example/all' }, 'https://files.example/all'],
  ])('is found by its address: %j', async (options, address) => {
    const urls: string[] = [];
    server = new Tus(address);
    sync = client({ ...options, fetch: (url, init) => { urls.push(url as string); return server.fetch(url, init); } });
    const run = add(sync.file(new Blob([LARGE])));
    await pass();

    expect(await ended(run.done)).toBeNull();
    expect(urls[0]).toBe(address);
    expect(urls[1]).toMatch(address.startsWith('https') ? new RegExp(`^${new URL(address).origin}/files/file_`) : /^\/files\/file_/);
  });

  it('may tell nothing of how much has come', async () => {
    server.troubles.push(() => new Response(null, { status: 201, headers: { Location: '/files/none' } }));
    add(sync.file(new Blob(['meow'])));
    await pass();

    expect(server.asked.slice(0, 2)).toEqual(['POST 4', 'PATCH 4']);
  });
});

describe('on the device', () => {
  it('a file waits for the next time', async () => {
    const storage = indexedDb({ account: ++number });
    server.troubles.push(...Array.from({ length: 50 }, () => lost));
    const before = client({ storage });
    const run = add(before.file(new Blob(['meow'], { type: 'image/png' })), before);
    await run.saved;
    await pass();
    await before.close();
    server.troubles.splice(0);
    const after = client({ storage });
    await pass(100);
    await pass(2000);

    expect(server.contents()).toEqual(['meow']);
    expect(server.done).toHaveLength(1);
    expect(after.queue.state.waiting).toEqual([]);
  });

  it('a command whose answer was lost is not brought its file again', async () => {
    const storage = memory();
    const before = client({ storage });
    const answers = server.fetch;
    let isDown = false;
    const down = client({ storage, fetch: (url, init) => (isDown && (url as string).endsWith('/commands') ? answers(url, init).then(() => lost()) : answers(url, init)) });
    isDown = true;
    add(down.file(new Blob(['meow'])), down);
    await before.queue.cancel('none');
    await pass();
    server.files.clear();
    await pass(3000);

    expect(server.done).toHaveLength(1);
    expect(server.asked).toEqual(['POST 4']);
  });

  it('two windows bring it once', async () => {
    const storage = memory();
    const [one, two] = [client({ storage }), client({ storage })];
    let answer: (response: Response) => void = () => undefined;
    server.troubles.push(() => new Promise((done) => { answer = done; }));
    add(one.file(new Blob(['meow'])), one);
    await pass(3000);
    expect(server.asked).toEqual(['POST 4']);
    expect(two.queue.state.waiting).toMatchObject([{ upload: { sent: 0, size: 0 } }]);
    answer(new Response(null, { status: 503 }));
    await pass(3000);

    expect(server.done).toHaveLength(1);
    expect(server.contents()).toEqual(['meow']);
  });

  it('a lock that has failed is tried again', async () => {
    const under = memory();
    let isBroken = true;
    const storage: Storage = {
      open: async () => {
        const one = await under.open();

        return { ...one, alone: (work, name) => (name === 'files' && isBroken ? Promise.reject(new Error('no lock')) : one.alone(work, name)) };
      },
    };
    const own = client({ storage });
    const run = add(own.file(new Blob(['meow'])), own);
    await pass();
    expect(server.asked).toEqual([]);
    isBroken = false;
    await pass(1100);

    expect(await ended(run.done)).toBeNull();
  });

  it('there is no such file any more', async () => {
    const run = add('file_AAAAAAAAAAAAAAAAAAAAAA');
    await pass();

    expect(await ended(run.done)).toBe('file_missing');
    expect(server.asked).toEqual([]);
  });

  it('what was chosen and not used is removed in a day', async () => {
    const storage = memory();
    const before = client({ storage });
    const [unused, used] = [before.file(new Blob(['1'])), before.file(new Blob(['2']))];
    server.troubles.push(...Array.from({ length: 50 }, () => lost));
    add(used, before);
    await pass();
    const soon = client({ storage });
    await pass();
    expect(await soon.blob(unused)).not.toBeNull();
    vi.setSystemTime(Date.now() + 86_400_001);
    const late = client({ storage });
    await pass();

    expect(await late.blob(unused)).toBeNull();
    expect(await late.blob(used)).not.toBeNull();
  });

  it('nothing stays when the user signs out', async () => {
    const storage = memory();
    const before = client({ storage });
    const name = before.file(new Blob(['meow']));
    await before.blob(name);
    await before.close({ data: 'forget' });

    expect(await client({ storage }).blob(name)).toBeNull();
  });

  it('a file takes the place of what can be read again', async () => {
    const under = memory();
    let isFull = true;
    const full = (always: boolean): Storage => ({
      open: async (): Promise<OpenStorage> => {
        const one = await under.open();

        return {
          ...one,
          change: (work) => one.change((tables) => work({
            ...bound(tables),
            put: (table, key, value) => (table === 'files' && isFull ? Promise.reject(new Error('full')) : tables.put(table, key, value)),
            clear: (table) => {
              isFull = always;

              return tables.clear(table);
            },
          })),
        };
      },
    });
    const run = add((sync = client({ storage: full(false) })).file(new Blob(['meow'])));
    await pass();
    expect(await ended(run.done)).toBeNull();

    isFull = true;
    const other = client({ storage: full(true) });
    const lostRun = add(other.file(new Blob(['meow'])), other);
    await pass();
    expect(await ended(lostRun.done)).toBe('not_saved');
  });
});

const bound = (tables: Parameters<Parameters<OpenStorage['change']>[0]>[0]): typeof tables => ({
  get: (table, key) => tables.get(table, key),
  all: (table, after) => tables.all(table, after),
  put: (table, key, value) => tables.put(table, key, value),
  delete: (table, key) => tables.delete(table, key),
  clear: (table) => tables.clear(table),
});

it('the types tell what a file is', () => {
  expect(typescript(schema, 'Server')).toContain(`        /**
         * The picture.
         * A file: what \`sync.file()\` gives.
         */
        readonly photo?: string;`);
});
