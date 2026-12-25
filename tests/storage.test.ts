import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { indexedDb, memory, type OpenStorage, type Storage } from '../src/index.js';

let number = 0;
const open: OpenStorage[] = [];
const opened = async (storage: Storage): Promise<OpenStorage> => {
  const one = await storage.open();
  open.push(one);

  return one;
};

afterEach(() => {
  open.splice(0).forEach((one) => { one.close(); });
  vi.unstubAllGlobals();
});

describe.each<[string, () => Storage]>([
  ['memory', memory],
  ['indexedDb', () => indexedDb({ account: ++number })],
])('the storage %s', (_, make) => {
  it('gives back what was put', async () => {
    const one = await opened(make());
    await one.change(async (tables) => {
      await tables.put('commands', 10, { a: [1, null] });
      await tables.put('commands', 9, 'b');
      await tables.put('commands', 11, 'c');
      await tables.delete('commands', 11);
      await tables.put('uses', 'x', 1);
      await tables.clear('uses');
    });

    expect(await one.change(async (tables) => [await tables.get('commands', 10), await tables.get('commands', 11), await tables.all('commands'), await tables.all('commands', 9), await tables.all('uses')])).toEqual([{ a: [1, null] }, undefined, [[9, 'b'], [10, { a: [1, null] }]], [[10, { a: [1, null] }]], []]);
  });

  it('changes everything or nothing', async () => {
    const one = await opened(make());
    await expect(one.change(async (tables) => {
      await tables.put('meta', 'a', 1);
      throw new Error('no');
    })).rejects.toThrow('no');

    expect(await one.change((tables) => tables.get('meta', 'a'))).toBeUndefined();
  });

  it('does one transaction after another, for all who have opened it', async () => {
    const storage = make();
    const [one, two] = [await opened(storage), await opened(storage)];
    const add = (to: OpenStorage): Promise<void> => to.change(async (tables) => { await tables.put('meta', 'n', (((await tables.get('meta', 'n')) ?? 0) as number) + 1); });
    await Promise.all([add(one), add(two), add(one), add(two)]);

    expect(await two.change((tables) => tables.get('meta', 'n'))).toBe(4);
  });

  it('tells the others, and not itself', async () => {
    const storage = make();
    const [one, two] = [await opened(storage), await opened(storage)];
    const heard: unknown[] = [];
    one.listen((message) => { heard.push(['one', message]); });
    two.listen((message) => { heard.push(['two', message]); });
    one.tell({ changed: [1] });
    await vi.waitFor(() => { expect(heard).toEqual([['two', { changed: [1] }]]); });
  });

  it('does the work alone', async () => {
    const work = vi.fn(() => Promise.resolve());

    expect(await (await opened(make())).alone(work, 'commands')).toBe(true);
    expect(work).toHaveBeenCalledOnce();
  });
});

it('the memory lets one work at a time', async () => {
  const storage = memory();
  const [one, two] = [await opened(storage), await opened(storage)];
  let end = (): void => undefined;
  const working = one.alone(() => new Promise((done) => { end = done; }), 'commands');
  expect(await two.alone(() => Promise.resolve(), 'commands')).toBe(false);
  end();
  expect(await working).toBe(true);
  await expect(two.alone(() => Promise.reject(new Error('no')), 'commands')).rejects.toThrow('no');

  expect(await one.alone(() => Promise.resolve(), 'commands')).toBe(true);
});

describe('the storage of a browser', () => {
  it('is here after the page is closed, and everyone has his own', async () => {
    const put = async (account: string | null): Promise<void> => {
      const one = await indexedDb({ account, name: 'shop' }).open();
      await one.change((tables) => tables.put('meta', 'who', account));
      expect(one.isDurable).toBe(true);
      one.close();
    };
    await put('anna');
    await put(null);
    const again = await opened(indexedDb({ account: 'anna', name: 'shop' }));

    expect(await again.change((tables) => tables.get('meta', 'who'))).toBe('anna');
  });

  it('asks for a lock where there are such ones', async () => {
    const taken = new Set<string>();
    vi.stubGlobal('navigator', {
      locks: {
        request: async (name: string, _: object, work: (lock: object | null) => Promise<boolean>) => {
          const isFree = !taken.has(name);
          taken.add(name);
          const result = await work(isFree ? {} : null);

          if (isFree) {
            taken.delete(name);
          }

          return result;
        },
      },
    });
    const storage = indexedDb({ account: ++number });
    const [one, two] = [await opened(storage), await opened(storage)];
    const inner = vi.fn(() => Promise.resolve());
    let isInner = true;
    await one.alone(async () => { isInner = await two.alone(inner, 'commands'); }, 'commands');

    expect([isInner, inner.mock.calls.length]).toEqual([false, 0]);
    expect(await two.alone(inner, 'commands')).toBe(true);
  });

  it.each([[undefined], [{}]])('works where there are no locks: %j', async (navigator) => {
    vi.stubGlobal('navigator', navigator);
    const work = vi.fn(() => Promise.resolve());

    expect(await (await opened(indexedDb({ account: ++number }))).alone(work, 'commands')).toBe(true);
    expect(work).toHaveBeenCalledOnce();
  });

  it('opens it again when the browser has closed it', async () => {
    const databases: IDBDatabase[] = [];
    // eslint-disable-next-line @typescript-eslint/unbound-method -- it is called with its own
    const { open: original } = IDBFactory.prototype;
    const spy = vi.spyOn(IDBFactory.prototype, 'open').mockImplementation(function (this: IDBFactory, ...given) {
      const request = original.apply(this, given);
      request.addEventListener('success', () => { databases.push(request.result); });

      return request;
    });
    const one = await opened(indexedDb({ account: ++number }));
    await one.change((tables) => tables.put('meta', 'a', 1));
    databases[0]?.onversionchange?.call(databases[0], new Event('versionchange') as IDBVersionChangeEvent);

    expect(await one.change((tables) => tables.get('meta', 'a'))).toBe(1);
    expect(databases).toHaveLength(2);
    spy.mockRestore();
  });

  it('works without a channel between the windows', async () => {
    vi.stubGlobal('BroadcastChannel', undefined);
    const one = await opened(indexedDb({ account: ++number }));
    one.listen(() => undefined);
    one.tell(1);

    expect(await one.alone(() => Promise.resolve(), 'commands')).toBe(true);
  });

  it('tells of its failures', async () => {
    const one = await opened(indexedDb({ account: ++number }));

    await expect(one.change((tables) => tables.put('meta', 'a', (() => 1) as unknown as number))).rejects.toThrow();
    await expect(one.change(async (tables) => { await tables.put('meta', 1, 1); await tables.get('meta', {} as string); })).rejects.toThrow();
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(function (this: IDBObjectStore) { this.transaction.abort(); throw new Error('The disk is full.'); });
    await expect(one.change((tables) => tables.put('meta', 'a', 1))).rejects.toThrow('The disk is full.');
  });

  it('fails when what was done could not be written', async () => {
    const one = await opened(indexedDb({ account: ++number }));
    const work = (): Promise<void> => { transaction.abort(); return Promise.resolve(); };
    let transaction = null as unknown as IDBTransaction;
    // eslint-disable-next-line @typescript-eslint/unbound-method -- it is called with its own
    const { transaction: original } = IDBDatabase.prototype;
    vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementationOnce(function (this: IDBDatabase, ...given) { transaction = original.apply(this, given); return transaction; });

    await expect(one.change(work)).rejects.toThrow('The transaction was aborted.');
  });

  it('fails when a request does', async () => {
    const one = await opened(indexedDb({ account: ++number }));
    vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementationOnce(function (this: IDBObjectStore) { this.put(1, 'a'); return this.add(1, 'a') as IDBRequest<unknown>; });

    await expect(one.change((tables) => tables.get('meta', 'a'))).rejects.toThrow();
  });
});
