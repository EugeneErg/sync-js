/**
 * By what the signals of the server come: Centrifugo, Mercure, a push of a telephone, a test. The client does not know, and
 * does the same with any of them: reads again. Without a channel it reads by time.
 */
export interface Channel {
  /** Opens a connection. It is called again after {@link Connection.close}. */
  open(listener: Listener): Connection;
}

export interface Connection {
  /** @param topics all that are to be heard from now on: those that were here before and are not now are not needed */
  listen(topics: ReadonlySet<string>): void;
  close(): void;
}

/** What a channel tells. */
export interface Listener {
  /**
   * Something of these topics has changed, or may have: a signal has come, or the channel has just begun to hear them, or
   * something could be lost while there was no connection. Once too often does no harm.
   */
  changed(topics: Iterable<string>): void;
  /** The signals come: there is no need to ask so often by time. */
  connected(): void;
  /** They do not, until the next `connected()`. The channel connects anew by itself. */
  disconnected(): void;
}

const GATHERING = 100; // ms: what comes meanwhile is read together
const SCATTER = 500; // ms: a popular topic must not bring everybody at one moment
const LINGERING = 30_000; // ms: one screen has gone, and the next one may come

/** What is known of the data on the screen. */
export interface Followed {
  readonly known: readonly { readonly content: { readonly topics: readonly string[] }; readonly askedAt: number }[];
  refresh(): void;
}

/** What the listening needs of the client. */
export interface Followers {
  /** Those who want to be refreshed, now. */
  all(): readonly Followed[];
  /** The number of the last request. */
  tick(): number;
  isVisible(): boolean;
  /** The signals begin to come, or cease. */
  turned(): void;
}

/** Turns the signals of a channel into readings. */
export class Listening {
  isConnected = false;
  private connection: Connection | null = null;
  private topics: ReadonlySet<string> = new Set();
  /** After which request a topic has changed: the data that were asked for later hold the change. */
  private readonly heard = new Map<string, number>();
  /** By which request everything heard before is read. */
  private readonly answered = new WeakMap<Followed, number>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private leaving: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly channel: Channel,
    private readonly followers: Followers,
  ) {}

  /** Somebody looks. */
  open(): void {
    clearTimeout(this.leaving);
    this.connection ??= this.channel.open({
      changed: (topics) => {
        for (const topic of topics) {
          this.heard.set(topic, this.followers.tick());
        }

        this.look();
      },
      connected: () => { this.turn(true); },
      disconnected: () => { this.turn(false); },
    });
  }

  /** Nobody looks now. */
  leave(): void {
    clearTimeout(this.leaving);
    this.leaving = setTimeout(() => { this.close(); }, LINGERING);
  }

  close(): void {
    clearTimeout(this.leaving);
    clearTimeout(this.timer);
    this.timer = undefined;
    this.connection?.close();
    this.connection = null;
    this.topics = new Set();
    this.heard.clear();
    this.isConnected = false;
  }

  /** The data have changed, and with them what is to be heard. */
  look(): void {
    const all = this.followers.all();

    if (this.connection === null || all.length === 0) {
      return;
    }

    const topics = new Set(all.flatMap(({ known }) => known.flatMap(({ content }) => content.topics)));

    if (topics.size !== this.topics.size || [...topics].some((topic) => !this.topics.has(topic))) {
      this.topics = topics;
      [...this.heard.keys()].filter((topic) => !topics.has(topic)).forEach((topic) => this.heard.delete(topic));
      this.connection.listen(topics);
    }

    if (all.some((one) => this.isBehind(one))) {
      this.timer ??= setTimeout(() => { this.read(); }, GATHERING + Math.random() * SCATTER);
    }
  }

  private read(): void {
    this.timer = undefined;

    if (!this.followers.isVisible()) {
      return; // everything is read again when the page is seen
    }

    for (const one of this.followers.all().filter((one) => this.isBehind(one))) {
      this.answered.set(one, this.followers.tick() + 1); // if it fails, it is asked again by its own rules, and not from here
      one.refresh();
    }
  }

  private isBehind(one: Followed): boolean {
    const answered = this.answered.get(one) ?? -Infinity;

    return one.known.some(({ content, askedAt }) => content.topics.some((topic) => (this.heard.get(topic) ?? -Infinity) >= Math.max(askedAt, answered)));
  }

  private turn(isConnected: boolean): void {
    if (this.isConnected !== isConnected) {
      this.isConnected = isConnected;
      this.followers.turned();
    }
  }
}
