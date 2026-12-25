import { applied, BrokenAnswer, type Content, type Entry, entryId, Reference, type Value } from './content.js';
import { pause, type RequestFailure } from './connection.js';
import { affected, type Applying } from './effects.js';
import type { Asking } from './exchange.js';
import { Horizon } from './horizon.js';
import { unpacked } from './packed.js';
import type { AskedPortion, PortionAnswer, PortionError, Selected, Violation } from './protocol.js';
import { type InnerPlan, insideOf, type Plan, type SentArguments } from './selection.js';
import type { Schema, SchemaRead } from './schema.js';
import type { KeptPart } from './shelf.js';
import { grow, kept, listed, type Shown, shown } from './view.js';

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
  /** As they go, and as the program has given them. */
  readonly args: SentArguments;
  readonly given: Readonly<Record<string, unknown>>;
  readonly described: SchemaRead;
  readonly plan: Plan;
  /** null: it gives no pages. */
  readonly size: number | null;
  readonly isList: boolean;
  readonly follow: boolean;
  /** It gives the pages of a list inside of one record, and not of its own. */
  readonly inside?: Inside;
}

interface Inside extends InnerPlan {
  /** How many records of the list are on the screen already. */
  readonly shown: number;
}

/** What a read needs of its client. */
export interface Reading {
  readonly schema: Schema;
  /** The commands that data with this horizon do not hold. */
  applying(horizon: Horizon): readonly Applying[];
  /** Whether some command is held by one of them and not by the other. */
  differ(one: Horizon, another: Horizon): boolean;
  /** The arguments with the keys the server has given; null while it has not yet. */
  real(read: AskedRead): SentArguments | null;
  /** The key by which the screen has known a record from the beginning. */
  first(type: string, key: string): string;
  /** A record of any read that has all these fields. */
  find(type: string, key: string, names: readonly string[]): Entry | null;
  ask(asking: Asking): void;
  /** Grows with every request: tells which was sent later. */
  tick(): number;
  /** What the storage has of it. */
  restore(read: AskedRead): Promise<readonly KeptPart[]>;
  /** @param parts none: it is to be forgotten */
  keep(read: AskedRead, parts: readonly LoadedPart[]): void;
  opened(read: OpenRead): void;
  closed(read: OpenRead): void;
}

/** A read somebody looks at. */
export interface OpenRead {
  readonly isFollowing: boolean;
  /** What the server has given, part by part. */
  readonly known: readonly { readonly content: Content; readonly horizon: Horizon; readonly askedAt: number }[];
  refresh(): void;
  /** The effects are to be laid anew. */
  touch(): void;
  publish(): void;
}

/** When data were asked for, and which commands they hold. */
interface Moment {
  readonly askedAt: number;
  readonly horizon: Horizon;
}

export interface LoadedPart extends Moment {
  readonly after: string | null;
  readonly until: string | null;
  readonly size: number | null;
  readonly content: Content;
}

/** A part of a list with bounds and a mark of its own. */
class Part {
  content: Content | null = null;
  error: ReadFailure | null = null;
  /** Grows when the part changes: an answer to a question asked before is thrown away. */
  revision = 0;
  /** When its data were asked for, and which commands they hold. */
  askedAt = 0;
  horizon = new Horizon(null);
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

  /**
   * Gives the next page. Nothing happens when there is none, or the last one has not come yet.
   *
   * @param list a list inside of a record, as it stands in the data: `books.more(book.reviews)`. When it is not there,
   *             nothing happens
   */
  more(...list: [] | [list: readonly unknown[] | null | undefined]): void;
}

export class LiveRead<Data> implements Read<Data>, OpenRead {
  private parts: Part[];
  private readonly listeners = new Set<(state: ReadState<Data>) => void>();
  private current: ReadState<Data> = NOTHING;
  private hasChanged = false;
  /** Nothing is asked for until it is known what the storage has. */
  private restoring: 'not yet' | 'now' | 'done' = 'not yet';
  /** The storage has something else. */
  private isDirty = false;
  /** The lists inside of the records that have more than their first page. */
  private readonly inner = new Map<string, Inner>();
  /** Those of them that are on the screen. */
  private readonly met = new Set<Inner>();
  private readonly plans = new Map<Plan, number>();
  /** What they tell now needs not be told on: it will be in a moment. */
  private isShowing = false;

  constructor(
    private readonly client: Reading,
    private readonly read: AskedRead,
  ) {
    this.parts = [this.first];
  }

  get state(): ReadState<Data> {
    return this.current;
  }

  get isFollowing(): boolean {
    return this.read.follow;
  }

  get known(): readonly { readonly content: Content; readonly horizon: Horizon; readonly askedAt: number }[] {
    return this.parts.flatMap(({ content, horizon, askedAt }) => (content === null ? [] : [{ content, horizon, askedAt }]));
  }

  touch(): void {
    this.changed();
  }

  subscribe(listener: (state: ReadState<Data>) => void): () => void {
    const own = (state: ReadState<Data>): void => { listener(state); }; // one function may be subscribed twice
    this.listeners.add(own);

    if (this.listeners.size === 1) {
      this.client.opened(this);
      this.changed();
      this.publish(); // commands may have been given while nobody looked
      void this.restore();
      this.inner.forEach((one) => { one.leave = this.look(one.read); });
    }

    own(this.current);

    return () => {
      if (this.listeners.delete(own) && this.listeners.size === 0) {
        this.client.closed(this);
        this.parts.forEach((part) => { clearTimeout(part.timer); });
        this.inner.forEach((one) => { one.leave(); });
      }
    };
  }

  refresh(): void {
    if (this.restoring !== 'done') {
      return;
    }

    for (const part of this.parts) {
      part.failures = 0;
      this.request(part);
    }

    this.inner.forEach(({ read }) => { read.refresh(); });
  }

  more(...given: [] | [list: readonly unknown[] | null | undefined]): void {
    if (given.length > 0) {
      grow(given[0] ?? []);

      return;
    }

    const last = this.parts.at(-1);
    const end = last?.content == null ? null : this.page(last.content).end;

    if (last === undefined || end === null || !this.current.hasMore) {
      return;
    }

    last.until = end; // from now on what is added after it belongs to the next one
    last.revision++;
    this.isDirty = true;
    const next = new Part(end, null, this.read.size);
    this.parts.push(next);
    this.request(next);
    this.changed();
    this.publish();
  }

  /** Tells the listeners, if there is something to tell. */
  publish(): void {
    this.isShowing = true;
    this.inner.forEach(({ read }) => { read.publish(); }); // they are shown by this one, and at one moment with it
    this.isShowing = false;

    if (!this.hasChanged) {
      return;
    }

    this.hasChanged = false;

    if (this.isDirty) {
      this.isDirty = false;
      this.client.keep(this.read, this.loaded);
    }

    const state = this.now();

    if (Object.entries(state).some(([name, value]) => !Object.is(value, this.current[name as keyof ReadState<Data>]))) {
      this.current = Object.freeze(state);

      for (const listener of [...this.listeners]) {
        listener(this.current);
      }
    }
  }

  private get first(): Part {
    return new Part(null, null, this.read.inside === undefined ? this.read.size : Math.min(this.read.inside.shown + this.read.inside.size, this.client.schema.limits.page));
  }

  /** The parts that have come, up to the first that has not. */
  private get loaded(): readonly LoadedPart[] {
    const missing = this.parts.findIndex(({ content }) => content === null);

    return (missing < 0 ? this.parts : this.parts.slice(0, missing)) as readonly LoadedPart[];
  }

  private async restore(): Promise<void> {
    if (this.restoring === 'not yet') {
      this.restoring = 'now';
      const parts = await this.client.restore(this.read);
      this.restoring = 'done';

      if (parts.length > 0) {
        this.parts = parts.map(({ after, until, size, rank, horizon, content }) => {
          const part = new Part(after, until, size);
          part.content = unpacked(content);
          part.askedAt = rank - parts.length; // before everything that is asked for now
          part.horizon = new Horizon(horizon);

          return part;
        });
        this.changed();
        this.publish();
      }
    }

    this.refresh();
  }

  private now(): ReadState<Data> {
    const isLoaded = this.parts[0]?.content != null || this.created !== null;
    const last = this.parts.findLast((part) => part.content !== null);
    const hasMore = last !== undefined && last === this.parts.at(-1) && this.page(last.content as Content).more;

    const data = isLoaded ? kept(this.current.data, this.data(hasMore)) : undefined;
    this.forget();
    const error = [...this.parts, ...[...this.inner.values()].map(({ read }) => read.state)].find((one) => one.error !== null)?.error ?? null;

    if (!isLoaded && error === null) {
      return NOTHING;
    }

    return { data, status: isLoaded ? 'ready' : 'error', stale: isLoaded && error !== null, error, hasMore };
  }

  /** What to lay the effects on when the record itself is not on the server yet. */
  private get created(): Content | null {
    const { key } = this.read.described;

    return key === undefined || this.client.real(this.read) !== null
      ? null
      : { root: new Reference(this.read.plan.type, this.read.args[key] as string), entries: new Map(), mark: null, topics: [], end: null, more: false };
  }

  private data(hasMore: boolean): Data {
    const latest = new Map<string, number>();
    const records: { readonly record: Shown; readonly askedAt: number }[] = [];

    this.parts.forEach((part, index) => {
      const content = part.content ?? (index === 0 ? this.created : null);

      if (content === null) {
        return;
      }

      const { content: now, pending } = affected(content, this.client.applying(part.horizon), {
        schema: this.client.schema,
        name: this.read.name,
        args: this.read.given,
        plan: this.read.plan,
        isList: this.read.isList,
        isFirst: index === 0,
        isLast: index === this.parts.length - 1 && !hasMore,
        inside: this.read.inside?.name ?? null,
        find: (type, key, names) => this.client.find(type, key, names),
      });

      const { inside } = this.read;
      const root = inside === undefined ? now : { ...now, root: this.page(now).items };
      const marks = { pending, first: (type: string, key: string) => this.client.first(type, key), inside: (plan: Plan, owner: Entry, name: string) => this.within(plan, owner, name) };

      for (const record of shown(root, inside?.items ?? this.read.plan, marks, (plan, owner, name) => { this.grow(plan, owner, name); })) {
        records.push({ record, askedAt: part.askedAt });
        latest.set(record.$key, Math.max(part.askedAt, latest.get(record.$key) ?? -Infinity));
      }
    });

    // while one of the parts is older, a record may stand in two of them
    const data = records.filter(({ record, askedAt }) => latest.get(record.$key) === askedAt).map(({ record }) => record);

    return (this.read.isList ? listed(data, hasMore, () => { this.more(); }) : (data[0] ?? null)) as Data;
  }

  /** The bounds of what has come, and the records of a list inside. */
  private page({ root, entries, end, more }: Content): Page {
    const { inside } = this.read;

    if (inside === undefined) {
      return { items: [], end, more };
    }

    const owner = root instanceof Reference ? entries.get(entryId(root.type, root.key)) : undefined; // it may be gone, or not for this user

    return (owner?.fields.get(inside.name) ?? { items: [], end: null, more: false }) as unknown as Page;
  }

  private within(plan: Plan, owner: Entry, name: string): { readonly items: readonly Shown[] | undefined } | null {
    const inner = this.inner.get(this.place(plan, owner, name));

    if (inner === undefined) {
      return null;
    }

    this.met.add(inner);

    return { items: inner.read.state.data };
  }

  /** The next page of a list inside. From now on the whole list is asked for by itself. */
  private grow(plan: Plan, owner: Entry, name: string): void {
    const { type, key } = owner;
    const place = this.place(plan, owner, name);

    if (this.listeners.size === 0 || this.inner.has(place)) {
      return;
    }

    const inside = insideOf(plan, name);
    const args = { type, key };
    const { items } = owner.fields.get(name) as unknown as Page;
    const read = new LiveRead<readonly Shown[]>(this.client, {
      name: '$record',
      args,
      given: args,
      described: { returns: type, keys: { key: { keyOf: type } } },
      plan: inside.plan,
      size: inside.size,
      isList: true,
      follow: this.read.follow,
      inside: { ...inside, shown: items.length },
    });
    this.inner.set(place, { read, leave: this.look(read) });
    this.changed();
    this.publish();
  }

  private look(read: LiveRead<readonly Shown[]>): () => void {
    this.isShowing = true; // it tells its state at once
    const leave = read.subscribe(() => {
      this.changed();

      if (!this.isShowing) {
        this.publish();
      }
    });
    this.isShowing = false;

    return leave;
  }

  /** The lists whose records are gone from the screen. */
  private forget(): void {
    for (const [place, inner] of this.inner) {
      if (!this.met.has(inner)) {
        inner.leave();
        this.inner.delete(place);
      }
    }

    this.met.clear();
  }

  private place(plan: Plan, { type, key }: Entry, name: string): string {
    const number = this.plans.get(plan) ?? this.plans.size;
    this.plans.set(plan, number); // one record may be chosen twice, each time with other fields

    return JSON.stringify([number, type, key, name]);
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
        const args = this.client.real(this.read);

        if (args === null || this.listeners.size === 0 || !this.parts.includes(into?.part ?? part)) {
          release(part, into);

          return null;
        }

        revision = part.revision;
        askedAt = this.client.tick();
        part.isAskedAgain = false;

        return this.asked(part, args);
      },
      answered: (answer, horizon) => {
        part.isAsking = false;

        if (revision === part.revision) {
          this.take(part, answer, { askedAt, horizon }, into);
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

  private asked({ after, until, size, content }: Part, args: SentArguments): AskedPortion {
    // others may have put records inside of the bounds
    const most = until === null || size === null ? size : Math.min(size * 2, this.client.schema.limits.page);
    const page = most === null ? {} : { page: { size: most, ...(after === null ? {} : { after }), ...(until === null ? {} : { until }) } };
    const { inside, plan: { sent } } = this.read;

    return {
      name: this.read.name,
      args,
      ...(inside === undefined ? { select: sent, ...page } : { select: { [inside.name]: { ...(sent[inside.name] as Exclude<Selected, true>), ...page } } }),
      mark: content?.mark ?? null,
    };
  }

  private take(part: Part, answer: PortionAnswer, moment: Moment, into: Filling | null): void {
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

    const { more, end } = this.page(content);

    if (part.until !== null && more && end !== null) {
      this.fill(into ?? new Filling(part), part, content, end, moment);
    } else {
      this.put(part, content, moment);

      if (into !== null) {
        this.replace(into, part);
      }
    }
  }

  private put(part: Part, content: Content, { askedAt, horizon }: Moment): void {
    this.isDirty ||= content !== part.content || this.client.differ(part.horizon, horizon);
    part.content = content;
    part.askedAt = askedAt;
    part.horizon = horizon;
    part.error = null;
    part.failures = 0;
    this.changed();
  }

  /** More records stand within the bounds now than one page holds: takes the rest, and until then shows what was there. */
  private fill(filling: Filling, part: Part, content: Content, end: string, moment: Moment): void {
    const got = new Part(part.after, end, part.size);
    this.put(got, content, moment);
    filling.got.push(got);
    filling.part.isAsking = true;
    this.request(new Part(end, part.until, part.size), filling);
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
      const { first } = this;
      this.parts = [first];
      this.isDirty = true;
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

interface Page {
  readonly items: readonly Value[];
  readonly end: string | null;
  readonly more: boolean;
}

/** A list inside of a record, with pages of its own. */
interface Inner {
  readonly read: LiveRead<readonly Shown[]>;
  leave: () => void;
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
