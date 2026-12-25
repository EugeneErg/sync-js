import { type Content, type Entry, entryId, Reference, type Value } from './content.js';
import { isTemporary } from './ids.js';
import type { Plan } from './selection.js';

/** A record as the program sees it. */
export type Shown = Readonly<Record<string, unknown>> & { readonly $key: string; readonly $pending: boolean };

/** What is known of the records besides their data. */
export interface Marks {
  readonly pending: ReadonlySet<string>;
  /** The key by which the screen has known the record from the beginning. */
  first(type: string, key: string): string;
  /** A list inside of a record that has its own pages by now; null: it has none. */
  inside(plan: Plan, owner: Entry, name: string): InnerList | null;
}

export interface InnerList {
  /** undefined until something of it has come */
  readonly items: readonly Shown[] | undefined;
}

export const UNMARKED: Marks = { pending: new Set(), first: (_, key) => key, inside: () => null };

interface Bounds {
  readonly more: boolean;
  /** Asks for the next page; undefined: there is nobody to ask. */
  readonly grow: (() => void) | undefined;
}

const bounds = new WeakMap<readonly unknown[], Bounds>();

/** Whether the server has more records of this list than it has given: "show more". */
export function hasMore(list: readonly unknown[]): boolean {
  return bounds.get(list)?.more ?? false;
}

/** Asks for the next page of a list, if there is one. */
export function grow(list: readonly unknown[]): void {
  bounds.get(list)?.grow?.();
}

/** Asks for the next page of a list inside of a record. */
export type Grow = (plan: Plan, owner: Entry, name: string) => void;

/** The records at the root of a portion, in their order. */
export function shown(content: Content, plan: Plan, marks: Marks = UNMARKED, grow?: Grow): readonly Shown[] {
  const viewer = new Viewer(content.entries, marks, grow);

  return (Array.isArray(content.root) ? (content.root as readonly Value[]) : [content.root])
    .map((one) => viewer.link(one, plan))
    .filter((one) => one !== null && one !== undefined);
}

class Viewer {
  /** What is made already: a record met by many paths is made once. */
  private readonly made = new Map<Plan, Map<string, Shown>>();
  /** Whether the record being made is cut somewhere, for it stands inside of itself. */
  private isCut = false;

  constructor(
    private readonly entries: ReadonlyMap<string, Entry>,
    private readonly marks: Marks,
    private readonly grow: Grow | undefined,
  ) {}

  /** null: there is no such record for this user; undefined: the chain has been cut, and there is more. */
  link(value: Value | undefined, plan: Plan, around: ReadonlySet<string> = new Set()): Shown | null | undefined {
    if (!(value instanceof Reference)) {
      return value === null || value === undefined ? null : undefined;
    }

    const id = entryId(value.type, value.key);
    const entry = this.entries.get(id);

    return entry === undefined ? null : this.record(id, entry, plan, around);
  }

  private record(id: string, entry: Entry, plan: Plan, around: ReadonlySet<string>): Shown {
    const known = this.made.get(plan)?.get(id);

    if (known !== undefined) {
      return known;
    }

    const wasCut = this.isCut;
    const isInside = around.has(id);
    const inside = new Set(around).add(id);
    const record: Record<string, unknown> = {
      $key: this.marks.first(entry.type, entry.key),
      $pending: this.marks.pending.has(id),
      [plan.key]: plan.isNumber && !isTemporary(entry.key) ? Number(entry.key) : entry.key,
    };
    this.isCut = isInside;

    for (const name of plan.version === null ? plan.values : [plan.version, ...plan.values]) {
      record[name] = entry.hidden.has(name) ? undefined : entry.fields.get(name);
    }

    for (const [name, { isMany, plan: inner }] of plan.links) {
      const value = entry.fields.get(name);

      if (inner === null && isInside) {
        record[name] = isMany ? listed([], false) : undefined; // a circle in the data: what stands here is shown above already
      } else if (entry.hidden.has(name)) {
        record[name] = undefined;
      } else if (isMany) {
        record[name] = this.list(value, inner ?? plan, inner === null ? inside : new Set(), this.marks.inside(plan, entry, name), () => { this.grow?.(plan, entry, name); });
      } else {
        record[name] = this.link(value, inner ?? plan, inner === null ? inside : new Set());
      }
    }

    const shown = Object.freeze(record) as Shown;

    if (!this.isCut) {
      const made = this.made.get(plan) ?? new Map<string, Shown>();
      this.made.set(plan, made.set(id, shown));
    }

    this.isCut ||= wasCut;

    return shown;
  }

  private list(value: Value | undefined, plan: Plan, around: ReadonlySet<string>, own: InnerList | null, grow: () => void): readonly Shown[] {
    if (own?.items !== undefined) {
      return own.items;
    }

    const page = Array.isArray(value) ? { items: value as readonly Value[], more: false } : (value as { items: readonly Value[]; more: boolean });

    return listed(
      page.items.map((one) => this.link(one, plan, around)).filter((one) => one !== null && one !== undefined),
      page.more && own === null, // the next page is on its way
      grow,
    );
  }
}

export function listed<T>(items: readonly T[], more: boolean, grow?: () => void): readonly T[] {
  const list = Object.freeze([...items]);
  bounds.set(list, { more, grow });

  return list;
}

/** The new data with the old objects wherever nothing has changed, so that a screen draws again only what has. */
export function kept<T>(before: unknown, now: T): T {
  if (Object.is(before, now)) {
    return now;
  }

  if (Array.isArray(before) && Array.isArray(now)) {
    return keptList(before, now) as T;
  }

  if (!isObject(before) || !isObject(now) || Array.isArray(before) || Array.isArray(now)) {
    return now;
  }

  const names = Object.keys(now);
  let isSame = names.length === Object.keys(before).length;
  const result: Record<string, unknown> = {};

  for (const name of names) {
    result[name] = kept(before[name], now[name]);
    isSame &&= name in before && Object.is(result[name], before[name]);
  }

  return (isSame ? before : Object.freeze(result)) as T;
}

function keptList(before: readonly unknown[], now: readonly unknown[]): readonly unknown[] {
  const known = new Map(before.map((one, index) => [identity(one, index), one]));
  const result = now.map((one, index) => kept(known.get(identity(one, index)), one));

  return result.length === before.length && hasMore(before) === hasMore(now) && result.every((one, index) => Object.is(one, before[index]))
    ? before
    : listed(result, hasMore(now), () => { grow(now); });
}

/** A record is looked for by its key, wherever in the list it stood; anything else by its place. */
function identity(one: unknown, index: number): unknown {
  return isObject(one) && typeof one.$key === 'string' ? one.$key : index;
}

function isObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null;
}
