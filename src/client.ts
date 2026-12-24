import { Exchange } from './exchange.js';
import { LiveRead, type OpenRead, type Read, type Reading } from './read.js';
import { type Schema, sentArguments, WrongRead } from './schema.js';
import { planned } from './selection.js';
import { browser, type Surroundings } from './surroundings.js';
import type { Choices, ReadArguments, ReadData, ReadName, Returned, Shape } from './types.js';

const DEFAULT_LIMIT = 50;
const FRESH = 60_000; // ms, while there are no signals
const SCATTER = 5000; // ms: after a failure of the server not all come at one moment

export interface ClientOptions {
  /** sync.schema.json of the server. */
  readonly schema: Schema;
  /** Where the server is: "/sync" when it is not said. */
  readonly url?: string;
  /** Added to every request, such as Authorization. */
  readonly headers?: () => HeadersInit | Promise<HeadersInit>;
  readonly fetch?: typeof fetch;
  readonly surroundings?: Surroundings;
}

export interface ReadOptions {
  /** How many records one page of the list has. */
  readonly limit?: number;
  /** false: is not refreshed by itself, as the results of a search. */
  readonly follow?: boolean;
}

export class Client<S extends object = Shape> {
  private readonly schema: Schema;
  private readonly exchange: Exchange;
  private readonly open = new Set<OpenRead>();
  private readonly surroundings: Surroundings;
  private readonly reading: Reading;
  private requests = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private unwatch: (() => void) | null = null;

  constructor({ schema, url = '/sync', headers = () => ({}), fetch: send = (...given) => fetch(...given), surroundings = browser() }: ClientOptions) {
    this.schema = schema;
    this.surroundings = surroundings;
    this.exchange = new Exchange({ url, headers, fetch: send }, () => {
      this.open.forEach((read) => { read.publish(); }); // all the parts of an answer are shown at one moment
    });
    this.reading = {
      largestPage: schema.limits.page,
      ask: (asking) => { this.exchange.ask(asking); },
      tick: () => ++this.requests,
      opened: (read) => {
        this.open.add(read);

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

    return new LiveRead(this.reading, {
      name,
      args: sentArguments(args as Readonly<Record<string, unknown>>, described),
      plan: planned(this.schema, described.returns, select),
      size: described.paged === true ? Math.min(limit, this.schema.limits.page) : null,
      isList: described.list === true,
      follow,
    });
  }

  /** Asks for nothing more. */
  close(): void {
    this.stop();
    this.exchange.close();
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
      }

      this.wait(FRESH);
    }, ms);
  }
}

export function createClient<S extends object = Shape>(options: ClientOptions): Client<S> {
  return new Client<S>(options);
}
