import { applied, BrokenAnswer, type Content } from './content.js';
import { type Asking, pause, type RequestFailure } from './exchange.js';
import type { AskedPortion, PortionAnswer, PortionError, Violation } from './protocol.js';
import type { Plan, SentArguments } from './selection.js';
import { kept, listed, type Shown, shown } from './view.js';

/** Why the data are not here, or are not fresh. */
export class ReadFailure extends Error {
  override readonly name = 'ReadFailure';

  constructor(
    readonly code: string,
    message: string,
    readonly violations: readonly Violation[] = [],
  ) {
    super(message);
  }
}

export interface ReadState<Data> {
  /** undefined until something has come. */
  readonly data: Data | undefined;
  /** "error": there are no data, and they cannot be got. */
  readonly status: 'loading' | 'ready' | 'error';
  /** The data are here, but it has not been possible to refresh them. */
  readonly stale: boolean;
  readonly error: ReadFailure | null;
  /** Whether `more()` would give something. */
  readonly hasMore: boolean;
}

export interface AskedRead {
  readonly name: string;
  readonly args: SentArguments;
  readonly plan: Plan;
  /** null: it gives no pages. */
  readonly size: number | null;
  readonly isList: boolean;
  readonly follow: boolean;
}

/** What a read needs of its client. */
export interface Reading {
  readonly largestPage: number;
  ask(asking: Asking): void;
  /** Grows with every request: tells which was sent later. */
  tick(): number;
  opened(read: OpenRead): void;
  closed(read: OpenRead): void;
}

/** A read somebody looks at. */
export interface OpenRead {
  readonly isFollowing: boolean;
  refresh(): void;
  publish(): void;
}

/** A part of a list with bounds and a mark of its own. */
class Part {
  content: Content | null = null;
  error: ReadFailure | null = null;
  /** Grows when the part changes: an answer to a question asked before is thrown away. */
  revision = 0;
  /** When its data were asked for. */
  askedAt = 0;
  isAsking = false;
  isAskedAgain = false;
  failures = 0;
  timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    readonly after: string | null,
    public until: string | null,
    public size: number | null,
  ) {}
}

const NOTHING: ReadState<never> = Object.freeze({ data: undefined, status: 'loading', stale: false, error: null, hasMore: false });

/** Data of the server on a screen. They are fresh as long as somebody is subscribed. */
export interface Read<Data> {
  /** What there is now: the same object until something changes. */
  readonly state: ReadState<Data>;

  /**
   * Tells the state at once and after every change of it.
   *
   * @returns what ends it
   */
  subscribe(listener: (state: ReadState<Data>) => void): () => void;

  /** Asks the server whether something has changed. Nothing happens while nobody is subscribed. */
  refresh(): void;

  /** Gives the next page. Nothing happens when there is none, or the last one has not come yet. */
  more(): void;
}

export class LiveRead<Data> implements Read<Data>, OpenRead {
  private parts: Part[];
  private readonly listeners = new Set<(state: ReadState<Data>) => void>();
  private current: ReadState<Data> = NOTHING;
  private hasChanged = false;

  constructor(
    private readonly client: Reading,
    private readonly read: AskedRead,
  ) {
    this.parts = [new Part(null, null, read.size)];
  }

  get state(): ReadState<Data> {
    return this.current;
  }

  get isFollowing(): boolean {
    return this.read.follow;
  }

  subscribe(listener: (state: ReadState<Data>) => void): () => void {
    const own = (state: ReadState<Data>): void => { listener(state); }; // one function may be subscribed twice
    this.listeners.add(own);

    if (this.listeners.size === 1) {
      this.client.opened(this);
      this.refresh();
    }

    own(this.current);

    return () => {
      if (this.listeners.delete(own) && this.listeners.size === 0) {
        this.client.closed(this);
        this.parts.forEach((part) => { clearTimeout(part.timer); });
      }
    };
  }

  refresh(): void {
    for (const part of this.parts) {
      part.failures = 0;
      this.request(part);
    }
  }

  more(): void {
    const last = this.parts.at(-1);
    const end = last?.content?.end ?? null;

    if (last === undefined || end === null || !this.current.hasMore) {
      return;
    }

    last.until = end; // from now on what is added after it belongs to the next one
    last.revision++;
    const next = new Part(end, null, this.read.size);
    this.parts.push(next);
    this.request(next);
    this.changed();
    this.publish();
  }

  /** Tells the listeners, if there is something to tell. */
  publish(): void {
    if (!this.hasChanged) {
      return;
    }

    this.hasChanged = false;
    const state = this.now();

    if (Object.entries(state).some(([name, value]) => !Object.is(value, this.current[name as keyof ReadState<Data>]))) {
      this.current = Object.freeze(state);

      for (const listener of [...this.listeners]) {
        listener(this.current);
      }
    }
  }

  private now(): ReadState<Data> {
    const isLoaded = this.parts[0]?.content != null;
    const error = this.parts.find((part) => part.error !== null)?.error ?? null;
    const last = this.parts.findLast((part) => part.content !== null);
    const hasMore = last === this.parts.at(-1) && last?.content?.more === true;

    return {
      data: isLoaded ? kept(this.current.data, this.data(hasMore)) : undefined,
      status: isLoaded ? 'ready' : 'error',
      stale: isLoaded && error !== null,
      error,
      hasMore,
    };
  }

  private data(hasMore: boolean): Data {
    const latest = new Map<string, number>();
    const records: { readonly record: Shown; readonly askedAt: number }[] = [];

    for (const { content, askedAt } of this.parts) {
      for (const record of content === null ? [] : shown(content, this.read.plan)) {
        records.push({ record, askedAt });
        latest.set(record.$key, Math.max(askedAt, latest.get(record.$key) ?? 0));
      }
    }

    // while one of the parts is older, a record may stand in two of them
    const data = records.filter(({ record, askedAt }) => latest.get(record.$key) === askedAt).map(({ record }) => record);

    return (this.read.isList ? listed(data, hasMore) : (data[0] ?? null)) as Data;
  }

  private changed(): void {
    this.hasChanged = true;
  }

  private request(part: Part, into: Filling | null = null): void {
    clearTimeout(part.timer);

    if (this.listeners.size === 0) {
      return;
    }

    if (part.isAsking) {
      part.isAskedAgain = true;

      return;
    }

    part.isAsking = true;
    let revision = part.revision;
    let askedAt = 0;
    this.client.ask({
      asked: () => {
        if (this.listeners.size === 0 || !this.parts.includes(into?.part ?? part)) {
          release(part, into);

          return null;
        }

        revision = part.revision;
        askedAt = this.client.tick();
        part.isAskedAgain = false;

        return this.asked(part);
      },
      answered: (answer) => {
        part.isAsking = false;

        if (revision === part.revision) {
          this.take(part, answer, askedAt, into);
        } else {
          part.isAskedAgain = true;
        }

        if (part.isAskedAgain) {
          part.isAskedAgain = false;
          this.request(part, into);
        }
      },
      failed: (failure, isLast) => {
        this.fail(into?.part ?? part, failure);

        if (isLast) {
          release(part, into);
        }
      },
    });
  }

  private asked({ after, until, size, content }: Part): AskedPortion {
    // others may have put records inside of the bounds
    const most = until === null || size === null ? size : Math.min(size * 2, this.client.largestPage);

    return {
      name: this.read.name,
      args: this.read.args,
      select: this.read.plan.sent,
      ...(most === null ? {} : { page: { size: most, ...(after === null ? {} : { after }), ...(until === null ? {} : { until }) } }),
      mark: content?.mark ?? null,
    };
  }

  private take(part: Part, answer: PortionAnswer, askedAt: number, into: Filling | null): void {
    if (answer.kind === 'error') {
      this.refused(part, answer.error, into);

      return;
    }

    let content: Content;

    try {
      content = applied(part.content, answer);
    } catch (error) {
      if (!(error instanceof BrokenAnswer) || part.content === null) {
        release(part, into);
        this.fail(into?.part ?? part, error as Error);
      } else {
        part.content = { ...part.content, mark: null }; // let it tell everything anew
        part.isAskedAgain = true;
      }

      return;
    }

    if (part.until !== null && content.more && content.end !== null) {
      this.fill(into ?? new Filling(part), part, content, askedAt);
    } else {
      this.put(part, content, askedAt);

      if (into !== null) {
        this.replace(into, part);
      }
    }
  }

  private put(part: Part, content: Content, askedAt: number): void {
    part.content = content;
    part.askedAt = askedAt;
    part.error = null;
    part.failures = 0;
    this.changed();
  }

  /** More records stand within the bounds now than one page holds: takes the rest, and until then shows what was there. */
  private fill(filling: Filling, part: Part, content: Content, askedAt: number): void {
    const got = new Part(part.after, content.end, part.size);
    this.put(got, content, askedAt);
    filling.got.push(got);
    filling.part.isAsking = true;
    this.request(new Part(content.end, part.until, part.size), filling);
  }

  private replace({ part, got }: Filling, last: Part): void {
    const place = this.parts.indexOf(part);
    part.isAsking = false;

    if (place >= 0) {
      this.parts.splice(place, 1, ...got, last);
      this.changed();

      if (part.isAskedAgain) {
        [...got, last].forEach((one) => { this.request(one); });
      }
    }
  }

  private refused(part: Part, error: PortionError, into: Filling | null): void {
    const own = into?.part ?? part;

    if (['too_many', 'too_heavy'].includes(error.code) && part.size !== null && part.size > 1) {
      part.size = Math.ceil(part.size / 2);
      part.isAskedAgain = true;

      return;
    }

    if (error.code === 'denied') {
      const first = new Part(null, null, this.read.size);
      this.parts = [first];
      this.fail(first, new ReadFailure(error.code, error.detail));

      return;
    }

    release(part, into);
    this.fail(own, new ReadFailure(error.code, error.detail, error.errors));

    if (error.code === 'internal') {
      own.timer = setTimeout(() => { this.request(own); }, pause(own.failures++));
    }
  }

  private fail(part: Part, failure: RequestFailure | ReadFailure | Error): void {
    part.error = failure instanceof ReadFailure ? failure : new ReadFailure('code' in failure ? failure.code : 'broken_answer', failure.message);
    this.changed();
  }
}

/** Lets the part be asked for again. */
function release(part: Part, into: Filling | null): void {
  part.isAsking = false;

  if (into !== null) {
    into.part.isAsking = false;
  }
}

/** The parts that are to take the place of one. */
class Filling {
  readonly got: Part[] = [];

  constructor(readonly part: Part) {}
}
