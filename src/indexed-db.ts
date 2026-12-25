import type { Json } from './protocol.js';
import type { OpenStorage, Storage, Table, TableKey, Tables } from './storage.js';

const VERSION = 2;
const TABLES: readonly Table[] = ['meta', 'commands', 'reads', 'uses', 'files'];

export interface IndexedDbOptions {
  /** Who has signed in: everyone has a storage of his own. null when the project knows no users. */
  readonly account: number | string | null;
  /** To tell apart several projects of one origin. */
  readonly name?: string;
}

/** The storage of a browser: it is here after the page is closed, and is one for all its windows. */
export function indexedDb({ account, name = 'sync' }: IndexedDbOptions): Storage {
  const title = account === null ? name : `${name} ${String(account)}`;

  return {
    open: async () => {
      const database = new Database(title);
      await database.open();

      return database;
    },
  };
}

class Database implements OpenStorage {
  readonly isDurable = true;
  private database: IDBDatabase | null = null;
  private readonly channel: BroadcastChannel | null;

  constructor(private readonly title: string) {
    this.channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(title);
  }

  async open(): Promise<IDBDatabase> {
    const opening = indexedDB.open(this.title, VERSION);
    opening.onupgradeneeded = () => {
      TABLES.filter((table) => !opening.result.objectStoreNames.contains(table)).forEach((table) => { opening.result.createObjectStore(table); });
    };
    const database = await answered(opening);
    const lost = (): void => {
      database.close();
      this.database = null;
    };
    database.onversionchange = lost; // a newer front waits for it
    database.onclose = lost; // a browser may do that by itself
    this.database = database;

    return database;
  }

  async change<Result>(work: (tables: Tables) => Promise<Result>): Promise<Result> {
    const database = this.database ?? (await this.open());
    const transaction = database.transaction(TABLES, 'readwrite');
    const committed = new Promise<void>((done, fail) => {
      transaction.oncomplete = () => { done(); };
      transaction.onabort = () => { fail(transaction.error ?? new Error('The transaction was aborted.')); };
    });
    committed.catch(() => undefined); // it is told of below
    let result: Result;

    try {
      result = await work(new Rows(transaction));
    } catch (error) {
      try {
        transaction.abort();
      } catch {
        // it is aborted already
      }

      throw error;
    }

    await committed;

    return result;
  }

  async alone(work: () => Promise<void>, name: string): Promise<boolean> {
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- old browsers and pages without https have none
    if (typeof navigator === 'undefined' || navigator.locks === undefined) {
      await work(); // two windows may send one command: the server does it once

      return true;
    }

    return navigator.locks.request(`${this.title} ${name}`, { ifAvailable: true }, async (lock) => {
      if (lock !== null) {
        await work();
      }

      return lock !== null;
    });
  }

  tell(message: Json): void {
    this.channel?.postMessage(message);
  }

  listen(listener: (message: Json) => void): void {
    this.channel?.addEventListener('message', ({ data }) => { listener(data as Json); });
  }

  close(): void {
    this.channel?.close();
    this.database?.close();
    this.database = null;
  }
}

class Rows implements Tables {
  constructor(private readonly transaction: IDBTransaction) {}

  get(table: Table, key: TableKey): Promise<Json | undefined> {
    return answered(this.transaction.objectStore(table).get(key) as IDBRequest<Json | undefined>);
  }

  async all(table: Table, after?: number): Promise<readonly (readonly [TableKey, Json])[]> {
    const store = this.transaction.objectStore(table);
    const range = after === undefined ? null : IDBKeyRange.lowerBound(after, true);
    const [keys, values] = await Promise.all([answered(store.getAllKeys(range)), answered(store.getAll(range) as IDBRequest<Json[]>)]);

    return keys.map((key, index) => [key as TableKey, values[index] as Json]);
  }

  async put(table: Table, key: TableKey, value: Json): Promise<void> {
    await answered(this.transaction.objectStore(table).put(value, key));
  }

  async delete(table: Table, key: TableKey): Promise<void> {
    await answered(this.transaction.objectStore(table).delete(key));
  }

  async clear(table: Table): Promise<void> {
    await answered(this.transaction.objectStore(table).clear());
  }
}

function answered<Result>(request: IDBRequest<Result>): Promise<Result> {
  return new Promise((done, fail) => {
    request.onsuccess = () => { done(request.result); };
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- it is a DOMException
    request.onerror = () => { fail(request.error); };
  });
}
