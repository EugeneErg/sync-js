import { type Channel, Listening } from './channel.js';
import { Connection } from './connection.js';
import type { Entry } from './content.js';
import { entryId } from './content.js';
import type { Effect } from './effects.js';
import { Exchange } from './exchange.js';
import type { Horizon } from './horizon.js';
import { Ids, isTemporary } from './ids.js';
import type { Json } from './protocol.js';
import { LiveQueue, type Queue, type Run } from './queue.js';
import { type AskedRead, LiveRead, type OpenRead, type Read, type Reading } from './read.js';
import { packed } from './packed.js';
import { type Schema, sentArguments, WrongRead } from './schema.js';
import { planned, type SentArguments } from './selection.js';
import { type Question, Shelf } from './shelf.js';
import { memory, type OpenStorage, type Storage } from './storage.js';
import { browser, type Surroundings } from './surroundings.js';
import type { Choices, CommandArguments, MaybeNone, CommandName, CommandResult, Effects, ReadArguments, ReadData, ReadName, Returned, Shape, TypeName } from './types.js';

const DEFAULT_LIMIT = 50;
const FRESH = 60_000; // ms, while there are no signals
const HEARING = 300_000; // ms, while they come: one of them may be lost
const SCATTER = 5000; // ms: after a failure of the server not all come at one moment

export interface ClientOptions<S = Shape> {
  /** sync.schema.json of the server. */
  readonly schema: Schema;
  /** Where the server is: "/sync" when it is not said. */
  readonly url?: string;
  /** Where the files are brought, by tus: "files" beside the `url`, when it is not said. */
  readonly files?: string;
  /** Added to every request, such as Authorization. */
  readonly headers?: () => HeadersInit | Promise<HeadersInit>;
  /** What to show at once for the commands, by their names. Without one the data change when the server has answered. */
  readonly effects?: Effects<S>;
  /** Where the commands and the data are kept. When it is not said, only until the page is closed. */
  readonly storage?: Storage;
  /** By what the server tells that something has changed. Without it the client asks every minute. */
  readonly channel?: Channel;
  readonly fetch?: typeof fetch;
  readonly surroundings?: Surroundings;
}

export interface ReadOptions {
  /** How many records one page of the list has. */
  readonly limit?: number;
  /** false: is not refreshed by itself, as the results of a search. */
  readonly follow?: boolean;
}

/** The client is closed while there are commands that are not done: they would be lost. */
export class PendingCommands extends Error {
  override readonly name = 'PendingCommands';
}

interface Stale {
  readonly seqs: readonly number[];
  readonly topics: ReadonlySet<string>;
  readonly records: ReadonlySet<string>;
}

export class Client<S extends object = Shape> {
  private readonly schema: Schema;
  private readonly exchange: Exchange;
  private readonly commands: LiveQueue;
  private readonly ids = new Ids();
  private readonly opened: Promise<OpenStorage>;
  private readonly open = new Set<OpenRead>();
  /** Those that are closed too, while the program keeps them. */
  private met: WeakRef<OpenRead>[] = [];
  private readonly surroundings: Surroundings;
  private readonly reading: Reading;
  private readonly listening: Listening | null;
  private requests = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private unwatch: (() => void) | null = null;
  /** An answer is being taken apart: all of it is shown at one moment. */
  private isAnswering = false;
  private stale: Stale[] = [];

  constructor({ schema, url = '/sync', files = url.replace(/[^/]*$/, 'files'), headers = () => ({}), effects = {}, fetch: send = (...given) => fetch(...given), storage = memory(), channel, surroundings = browser() }: ClientOptions<S>) {
    const connection = new Connection(url, send, headers);
    this.schema = schema;
    this.surroundings = surroundings;
    this.opened = opened(storage);
    const shelf = new Shelf(this.opened, async () => {
      await this.commands.loaded;

      return this.commands.client;
    }, schema);
    void shelf.tidy();
    this.exchange = new Exchange(connection, {
      known: () => this.commands.known,
      learned: (outcomes) => {
        this.isAnswering = true;
        this.commands.learned(outcomes);
      },
      settled: () => {
        this.isAnswering = false;
        this.stale.splice(0).forEach((one) => { this.refresh(one); });
        this.commands.settle();
        this.publish();
      },
    });
    this.commands = new LiveQueue(schema, connection, this.ids, effects as Readonly<Record<string, Effect | undefined>>, {
      seen: (type, key) => this.seen(type, key),
      show: () => {
        this.open.forEach((read) => { read.touch(); });

        if (!this.isAnswering) {
          this.publish();
        }
      },
      refresh: (seqs, topics, records) => {
        if (this.isAnswering) {
          this.stale.push({ seqs, topics, records });
        } else {
          this.refresh({ seqs, topics, records });
        }
      },
      holds: (seq) => this.exchange.holds(seq) && this.known.every(({ horizon }) => horizon.has(seq)),
    }, this.opened, files);
    this.listening = channel === undefined ? null : new Listening(channel, {
      all: () => [...this.open].filter(({ isFollowing }) => isFollowing),
      tick: () => this.requests,
      isVisible: () => surroundings.isVisible(),
      turned: () => {
        if (this.open.size > 0) {
          this.wait(this.pause);
        }
      },
    });
    this.reading = {
      schema,
      ask: (asking) => { this.exchange.ask(asking); },
      tick: () => ++this.requests,
      applying: (horizon) => this.commands.applying(horizon),
      differ: (one, another) => this.commands.differ(one, another),
      real: ({ args, described }) => {
        const real = this.commands.real(args, described) as SentArguments;

        return Object.keys(described.keys ?? {}).some((name) => [real[name]].flat().some(isTemporary)) ? null : real;
      },
      first: (type, key) => this.ids.first(type, key),
      find: (type, key, names) => this.find(type, key, names),
      restore: async (read) => {
        await this.commands.loaded;
        const question = this.question(read);

        return question === null ? [] : shelf.load(question);
      },
      keep: (read, parts) => {
        const question = this.question(read) as Question; // what has come has been asked for
        const moments = [...new Set(parts.map(({ askedAt }) => askedAt))].sort((one, another) => one - another);
        void shelf.save(question, parts.map(({ after, until, size, content, askedAt, horizon }) => ({ after, until, size, rank: moments.indexOf(askedAt), horizon: horizon.kept, content: packed(content) })));
      },
      opened: (read) => {
        this.open.add(read);
        this.met = [...this.met.filter((one) => ![undefined, read].includes(one.deref())), new WeakRef(read)];

        if (this.open.size === 1) {
          this.start();
        }
      },
      closed: (read) => {
        this.open.delete(read);

        if (this.open.size === 0) {
          this.stop();
        }
      },
    };
  }

  /** The commands that are not done yet, and those that were rejected. */
  get queue(): Queue {
    return this.commands;
  }

  /**
   * Data of the server. Nothing is asked for until somebody subscribes.
   *
   * @throws WrongRead when the schema has no such thing
   */
  read<Name extends ReadName<S>, const Chosen>(
    name: Name,
    args: ReadArguments<S, Name>,
    select: Chosen & Choices<S, Returned<S, Name>, Chosen>,
    { limit = DEFAULT_LIMIT, follow = true }: ReadOptions = {},
  ): Read<ReadData<S, Name, Chosen>> {
    const described = this.schema.reads[name];

    if (described === undefined) {
      throw new WrongRead(`There is no read "${name}" in the schema.`);
    }

    const given = args as Readonly<Record<string, unknown>>;

    return new LiveRead(this.reading, {
      name,
      given,
      args: sentArguments(given, described),
      described,
      plan: planned(this.schema, described.returns, select),
      size: described.paged === true ? Math.min(limit, this.schema.limits.page) : null,
      isList: described.list === true,
      follow,
    });
  }

  /**
   * Gives a command: its effect is on the screen at once, and it is sent until the server has answered.
   *
   * @throws WrongCommand when the schema has no such one
   */
  run<Name extends CommandName<S>>(name: Name, ...[args]: MaybeNone<CommandArguments<S, Name>>): Run<CommandResult<S, Name>> {
    return this.commands.run(name, (args ?? {})) as Run<CommandResult<S, Name>>;
  }

  /**
   * The key of a record that a command will create. It may be used at once, in other commands too.
   *
   * @throws WrongCommand when nothing creates such records
   */
  newId(type: TypeName<S>): string {
    return this.commands.newId(type);
  }

  /**
   * Keeps a file the user has chosen. Give its name to a command at once: the file goes by itself, and the command after it.
   *
   * @returns the name
   */
  file(blob: Blob): string {
    return this.commands.files.add(blob);
  }

  /** A file by its name, to show it before the server has it; null when no command that is not done speaks of it. */
  blob(name: string): Promise<Blob | null> {
    return this.commands.files.blob(name);
  }

  /**
   * Asks for nothing more and sends nothing more. What the storage keeps is there the next time.
   *
   * @param pending 'discard': the commands that are not done may be lost
   * @param data    'forget': nothing of this user is to stay on the device
   *
   * @throws PendingCommands when commands would be lost, and it is not said that they may
   */
  async close({ pending, data }: { readonly pending?: 'discard'; readonly data?: 'forget' } = {}): Promise<void> {
    const storage = await this.opened;
    await this.commands.loaded;
    const { length } = this.commands.state.waiting;

    if (length > 0 && pending !== 'discard' && (data === 'forget' || !storage.isDurable)) {
      throw new PendingCommands(`There are ${String(length)} commands that are not done yet.`);
    }

    this.stop();
    this.listening?.close();
    this.exchange.close();
    await this.commands.close(data === 'forget');
    storage.close();
  }

  private question(read: AskedRead): Question | null {
    const args = this.reading.real(read);

    return args === null ? null : { name: read.name, args, select: read.plan.sent as unknown as Json, size: read.size };
  }

  private get known(): OpenRead['known'] {
    return this.met.flatMap((read) => read.deref()?.known ?? []);
  }

  private publish(): void {
    this.open.forEach((read) => { read.publish(); }); // all the parts of an answer are shown at one moment
    this.listening?.look();
  }

  private refresh({ seqs, topics, records }: Stale): void {
    for (const read of this.open) {
      const isTouched = read.known.some(({ content, horizon }) => seqs.some((seq) => !horizon.has(seq)) && (content.topics.some((topic) => topics.has(topic)) || [...records].some((id) => content.entries.has(id))));

      if (isTouched || read.known.length === 0) {
        read.refresh();
      }
    }
  }

  private seen(type: string, key: string): { readonly version: Json; readonly horizon: Horizon } | null {
    const { name } = this.schema.types[type]?.version as { readonly name: string };
    const latest = this.known
      .filter(({ content }) => content.entries.get(entryId(type, key))?.fields.has(name) === true)
      .toSorted((one, another) => another.askedAt - one.askedAt)[0];

    return latest === undefined ? null : { version: latest.content.entries.get(entryId(type, key))?.fields.get(name) as Json, horizon: latest.horizon };
  }

  private find(type: string, key: string, names: readonly string[]): Entry | null {
    return this.known.map(({ content }) => content.entries.get(entryId(type, key))).find((entry) => entry !== undefined && names.every((name) => entry.fields.has(name))) ?? null;
  }

  private start(): void {
    this.unwatch = this.surroundings.watch({
      visible: () => { this.wait(0); },
      online: () => { this.wait(Math.random() * SCATTER); },
    });
    this.wait(this.pause);
    this.listening?.open();
  }

  private stop(): void {
    this.listening?.leave();
    clearTimeout(this.timer);
    this.unwatch?.();
    this.unwatch = null;
  }

  private get pause(): number {
    return this.listening?.isConnected === true ? HEARING : FRESH;
  }

  private wait(ms: number): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      if (this.surroundings.isVisible()) {
        this.open.forEach((read) => {
          if (read.isFollowing) {
            read.refresh();
          }
        });
        this.exchange.wake();
        this.commands.wake();
      }

      this.wait(this.pause);
    }, ms);
  }
}

/** What the user does must work without a storage too, though it is not kept then. */
async function opened(storage: Storage): Promise<OpenStorage> {
  try {
    const open = await storage.open();
    await open.change((tables) => tables.get('meta', 'client'));

    return open;
  } catch (error) {
    console.warn('sync: there is no storage: everything is kept only until the page is closed.', error);

    return memory().open();
  }
}

export function createClient<S extends object = Shape>(options: ClientOptions<S>): Client<S> {
  return new Client<S>(options);
}
