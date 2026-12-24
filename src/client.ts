import { Connection } from './connection.js';
import type { Entry } from './content.js';
import { entryId } from './content.js';
import type { Effect } from './effects.js';
import { Exchange } from './exchange.js';
import type { Horizon } from './horizon.js';
import { Ids, isTemporary } from './ids.js';
import type { Json } from './protocol.js';
import { LiveQueue, type Queue, type Run } from './queue.js';
import { LiveRead, type OpenRead, type Read, type Reading } from './read.js';
import { type Schema, sentArguments, WrongRead } from './schema.js';
import { planned, type SentArguments } from './selection.js';
import { browser, type Surroundings } from './surroundings.js';
import type { Choices, CommandArguments, MaybeNone, CommandName, CommandResult, Effects, ReadArguments, ReadData, ReadName, Returned, Shape, TypeName } from './types.js';

const DEFAULT_LIMIT = 50;
const FRESH = 60_000; // ms, while there are no signals
const SCATTER = 5000; // ms: after a failure of the server not all come at one moment

export interface ClientOptions<S = Shape> {
  /** sync.schema.json of the server. */
  readonly schema: Schema;
  /** Where the server is: "/sync" when it is not said. */
  readonly url?: string;
  /** Added to every request, such as Authorization. */
  readonly headers?: () => HeadersInit | Promise<HeadersInit>;
  /** What to show at once for the commands, by their names. Without one the data change when the server has answered. */
  readonly effects?: Effects<S>;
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
  private readonly open = new Set<OpenRead>();
  /** Those that are closed too, while the program keeps them. */
  private met: WeakRef<OpenRead>[] = [];
  private readonly surroundings: Surroundings;
  private readonly reading: Reading;
  private requests = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private unwatch: (() => void) | null = null;
  /** An answer is being taken apart: all of it is shown at one moment. */
  private isAnswering = false;
  private stale: Stale[] = [];

  constructor({ schema, url = '/sync', headers = () => ({}), effects = {}, fetch: send = (...given) => fetch(...given), surroundings = browser() }: ClientOptions<S>) {
    const connection = new Connection(url, send, headers);
    this.schema = schema;
    this.surroundings = surroundings;
    this.exchange = new Exchange(connection, {
      known: () => this.commands.known,
      learned: (outcomes) => {
        this.isAnswering = true;
        this.commands.learned(outcomes);
      },
      settled: () => {
        this.isAnswering = false;
        this.stale.splice(0).forEach((one) => { this.refresh(one); });
        this.commands.forget();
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
    });
    this.reading = {
      schema,
      ask: (asking) => { this.exchange.ask(asking); },
      tick: () => ++this.requests,
      applying: (horizon) => this.commands.applying(horizon),
      real: ({ args, described }) => {
        const real = this.commands.real(args, described) as SentArguments;

        return Object.keys(described.keys ?? {}).some((name) => [real[name]].flat().some(isTemporary)) ? null : real;
      },
      first: (type, key) => this.ids.first(type, key),
      find: (type, key, names) => this.find(type, key, names),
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
   * Asks for nothing more and sends nothing more.
   *
   * @param pending 'discard': the commands that are not done may be lost
   *
   * @throws PendingCommands when there are such ones, and it is not said that they may
   */
  close({ pending }: { readonly pending?: 'discard' } = {}): void {
    const { length } = this.commands.state.waiting;

    if (length > 0 && pending !== 'discard') {
      throw new PendingCommands(`There are ${String(length)} commands that are not done yet.`);
    }

    this.stop();
    this.exchange.close();
    this.commands.close();
  }

  private get known(): OpenRead['known'] {
    return this.met.flatMap((read) => read.deref()?.known ?? []);
  }

  private publish(): void {
    this.open.forEach((read) => { read.publish(); }); // all the parts of an answer are shown at one moment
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
    this.wait(FRESH);
  }

  private stop(): void {
    clearTimeout(this.timer);
    this.unwatch?.();
    this.unwatch = null;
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

      this.wait(FRESH);
    }, ms);
  }
}

export function createClient<S extends object = Shape>(options: ClientOptions<S>): Client<S> {
  return new Client<S>(options);
}
