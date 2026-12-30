import type { Json } from './protocol.js';

/** In "files" the values hold a Blob, and in the others only what JSON has. A later version may have more tables: make one by its name. */
export type Table = 'meta' | 'commands' | 'reads' | 'uses' | 'files';
export type TableKey = number | string;

/** The tables within one transaction. */
export interface Tables {
  /** @returns undefined when there is no such one */
  get(table: Table, key: TableKey): Promise<Json | undefined>;
  /** Everything in the order of the keys; with a number, only what is after it. */
  all(table: Table, after?: number): Promise<readonly (readonly [TableKey, Json])[]>;
  put(table: Table, key: TableKey, value: Json): Promise<void>;
  delete(table: Table, key: TableKey): Promise<void>;
  clear(table: Table): Promise<void>;
}

/** Where a client keeps the commands and what it has read. One is for one user: another must not see it. */
export interface Storage {
  /** Called once by every client; several of them, such as the windows of a browser, may work with one storage. */
  open(): Promise<OpenStorage>;
}

export interface OpenStorage {
  /** Whether it is all here after the program has ended. */
  readonly isDurable: boolean;
  /** All or nothing, one transaction after another. The work waits for nothing but the tables. */
  change<Result>(work: (tables: Tables) => Promise<Result>): Promise<Result>;
  /**
   * Does the work, unless another client of this storage is doing the same now.
   *
   * @param name of the work: different ones do not hinder each other
   *
   * @returns whether it was done
   */
  alone(work: () => Promise<void>, name: string): Promise<boolean>;
  /** Tells the other clients of this storage. */
  tell(message: Json): void;
  /** @param listener what the others tell; there is one */
  listen(listener: (message: Json) => void): void;
  close(): void;
}

/** Lives as long as the page. */
export function memory(): Storage {
  const tables = new Map<Table, Map<TableKey, Json>>();
  const clients = new Map<object, (message: Json) => void>();
  let last: Promise<unknown> = Promise.resolve();
  const busy = new Set<string>();

  return {
    open: () => {
      const own = {};

      return Promise.resolve({
        isDurable: false,
        change: <Result>(work: (tables: Tables) => Promise<Result>): Promise<Result> => {
          const result = last.then(async () => {
            const changing = new Changing(tables);
            const given = await work(changing);
            changing.commit();

            return given;
          });
          last = result.catch(() => undefined);

          return result;
        },
        alone: async (work, name) => {
          if (busy.has(name)) {
            return false;
          }

          busy.add(name);

          try {
            await work();
          } finally {
            busy.delete(name);
          }

          return true;
        },
        tell: (message) => {
          clients.forEach((listener, client) => {
            if (client !== own) {
              queueMicrotask(() => { listener(message); });
            }
          });
        },
        listen: (listener) => { clients.set(own, listener); },
        close: () => { clients.delete(own); },
      });
    },
  };
}

/** The tables with the changes that are not committed yet. */
class Changing implements Tables {
  private readonly own = new Map<Table, Map<TableKey, Json>>();

  constructor(private readonly tables: Map<Table, Map<TableKey, Json>>) {}

  get(table: Table, key: TableKey): Promise<Json | undefined> {
    return Promise.resolve(this.now(table).get(key));
  }

  all(table: Table, after?: number): Promise<readonly (readonly [TableKey, Json])[]> {
    return Promise.resolve([...this.now(table)].filter(([key]) => after === undefined || (key as number) > after).sort(([one], [another]) => (one < another ? -1 : 1)));
  }

  put(table: Table, key: TableKey, value: Json): Promise<void> {
    this.changed(table).set(key, value);

    return Promise.resolve();
  }

  delete(table: Table, key: TableKey): Promise<void> {
    this.changed(table).delete(key);

    return Promise.resolve();
  }

  clear(table: Table): Promise<void> {
    this.own.set(table, new Map());

    return Promise.resolve();
  }

  commit(): void {
    this.own.forEach((rows, table) => { this.tables.set(table, rows); });
  }

  private now(table: Table): ReadonlyMap<TableKey, Json> {
    return this.own.get(table) ?? this.tables.get(table) ?? new Map<TableKey, Json>();
  }

  private changed(table: Table): Map<TableKey, Json> {
    const rows = this.own.get(table) ?? new Map(this.tables.get(table));
    this.own.set(table, rows);

    return rows;
  }
}
