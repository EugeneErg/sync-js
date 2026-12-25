import { type Content, type Entry, entryId, Reference, type Value } from './content.js';
import type { Plan } from './selection.js';
import type { Schema, SchemaField } from './schema.js';

type Fields = Readonly<Record<string, unknown>>;
type Matches = (args: Readonly<Record<string, unknown>>) => boolean;

/** The records of a list, as an effect changes them. */
export interface DraftList {
  /** At the beginning, if the beginning is shown. */
  prepend(id: number | string): void;
  /** At the end, if the end is shown. */
  append(id: number | string): void;
  remove(id: number | string): void;
}

/** The data on the screen, as if the command were done already. */
export interface Draft {
  create(type: string, id: number | string, fields: Fields): void;
  /** Nothing happens when there is no such record here. */
  update(type: string, id: number | string, fields: Fields | ((old: Fields) => Fields)): void;
  /** Takes the record away from everywhere. */
  remove(type: string, id: number | string): void;
  /** @param matches says by the arguments which of these lists; needed when the read has any */
  read(name: string, matches?: Matches): DraftList;
  /** A list inside of a record: the reviews of a book. */
  list(type: string, id: number | string, field: string, matches?: Matches): DraftList;
}

/** Shows at once what a command will do. It is called again after every change of the data, so it keeps nothing and asks nobody. */
export type Effect = (draft: Draft, args: Readonly<Record<string, unknown>>) => void;

/** A command whose result the data do not hold yet. */
export interface Applying {
  readonly name: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly effect: Effect;
}

/** Where the effects are laid. */
export interface Ground {
  readonly schema: Schema;
  readonly name: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly plan: Plan;
  readonly isList: boolean;
  readonly isFirst: boolean;
  readonly isLast: boolean;
  /** When it is the page of a list inside of a record: the name of that list. */
  readonly inside: string | null;
  /** A record of another read that has all these fields. */
  find(type: string, key: string, names: readonly string[]): Entry | null;
}

export interface Affected {
  readonly content: Content;
  /** The records that are not yet as the server has them. */
  readonly pending: ReadonlySet<string>;
}

/** The data with what the commands will do to them. */
export function affected(content: Content, commands: readonly Applying[], ground: Ground): Affected {
  if (commands.length === 0) {
    return { content, pending: new Set() };
  }

  const draft = new Drafted(content, ground);

  for (const { name, args, effect } of commands) {
    try {
      effect(draft, args);
    } catch (error) {
      console.error(`sync: the effect of "${name}" has failed.`, error);
    }
  }

  return { content: { ...content, root: draft.root, entries: draft.entries }, pending: draft.pending };
}

class Drafted implements Draft {
  root: Value;
  readonly entries: Map<string, Entry>;
  readonly pending = new Set<string>();
  /** The names that are asked for of each type. */
  private readonly names: ReadonlyMap<string, ReadonlySet<string>>;

  constructor(
    content: Content,
    private readonly ground: Ground,
  ) {
    this.root = content.root;
    this.entries = new Map(content.entries);
    this.names = namesOf(ground.plan);
  }

  create(type: string, id: number | string, fields: Fields): void {
    const values = new Map<string, Value>();

    for (const name of this.namesOf(type)) {
      const field = this.field(type, name);
      const given = fields[base(name)];
      const value = given === undefined ? nothing(field) : this.value(field, given);

      if (value === undefined) {
        console.warn(`sync: an effect has created a "${type}" without "${name}", so it is not shown until the server answers.`);

        return;
      }

      values.set(name, value);
    }

    this.put({ type, key: String(id), fields: values, hidden: new Set() });
  }

  update(type: string, id: number | string, change: Fields | ((old: Fields) => Fields)): void {
    const entry = this.entries.get(entryId(type, String(id)));

    if (entry === undefined) {
      return;
    }

    const fields = typeof change === 'function' ? change(this.plain(entry)) : change;
    const values = new Map(entry.fields);

    for (const name of entry.fields.keys()) {
      const given = fields[base(name)];

      if (given !== undefined) {
        values.set(name, this.value(this.field(type, name), given));
      }
    }

    this.put({ ...entry, fields: values });
  }

  remove(type: string, id: number | string): void {
    this.entries.delete(entryId(type, String(id))); // where it stood, there is nothing now
  }

  read(name: string, matches?: Matches): DraftList {
    const { ground } = this;

    if (name !== ground.name || !ground.isList || !isMatched(`the read "${name}"`, ground.args, matches)) {
      return NOWHERE;
    }

    return this.changing(ground.plan.type, (change) => { this.root = change(this.root as readonly Value[]); }, ground.isFirst, ground.isLast);
  }

  list(type: string, id: number | string, field: string, matches?: Matches): DraftList {
    const { many } = this.field(type, field);

    if (many === undefined) {
      throw new Error(`"${field}" of "${type}" is not a link to many.`);
    }

    const entry = this.entries.get(entryId(type, String(id)));
    const lists = [...(entry?.fields.keys() ?? [])]
      .filter((name) => base(name) === field && isMatched(`the list "${field}"`, this.ground.plan.arguments.get(`${type} ${name}`) as Readonly<Record<string, unknown>>, matches))
      .map((name) => this.inner(entryId(type, String(id)), name, many));

    return {
      prepend: (one) => { lists.forEach((list) => { list.prepend(one); }); },
      append: (one) => { lists.forEach((list) => { list.append(one); }); },
      remove: (one) => { lists.forEach((list) => { list.remove(one); }); },
    };
  }

  private inner(owner: string, name: string, target: string): DraftList {
    const entry = this.entries.get(owner) as Entry;
    const value = entry.fields.get(name) as readonly Value[] | Paged;
    const isWhole = isList(value) || !value.more;

    return this.changing(target, (change) => {
      const now = this.entries.get(owner) as Entry;
      const old = now.fields.get(name) as readonly Value[] | Paged;
      this.put({ ...now, fields: new Map(now.fields).set(name, isList(old) ? change(old) : { ...old, items: change(old.items) }) });
    }, name !== this.ground.inside || this.ground.isFirst, name === this.ground.inside ? this.ground.isLast : isWhole);
  }

  private changing(type: string, change: (how: (items: readonly Value[]) => readonly Value[]) => void, isFirst: boolean, isLast: boolean): DraftList {
    const without = (items: readonly Value[], key: string): Value[] => items.filter((one) => !(one instanceof Reference && one.type === type && one.key === key));
    const add = (id: number | string, how: (items: Value[], one: Reference) => Value[]): void => {
      const key = String(id);
      const one = this.linked(type, id);
      change((items) => how(without(items, key), one));
    };

    return {
      prepend: (id) => {
        if (isFirst) {
          add(id, (items, one) => [one, ...items]);
        }
      },
      append: (id) => {
        if (isLast) {
          add(id, (items, one) => [...items, one]);
        }
      },
      remove: (id) => { change((items) => without(items, String(id))); },
    };
  }

  private put(entry: Entry): void {
    const id = entryId(entry.type, entry.key);
    this.entries.set(id, entry);
    this.pending.add(id);
  }

  private namesOf(type: string): readonly string[] {
    return [...(this.names.get(type) ?? [])].filter((name) => name !== this.ground.inside); // only the owner has that
  }

  private field(type: string, name: string): SchemaField {
    return this.ground.schema.types[type]?.fields[base(name)] ?? {};
  }

  private value(field: SchemaField, given: unknown): Value {
    if (field.many !== undefined) {
      const items = (given as readonly (number | string)[]).map((id) => this.linked(field.many as string, id));

      return field.paged === true ? { items, end: null, more: false } : items;
    }

    return field.one !== undefined && given !== null ? this.linked(field.one, given as number | string) : (given as Value);
  }

  private linked(type: string, id: number | string): Reference {
    const key = String(id);
    const found = this.entries.has(entryId(type, key)) ? null : this.ground.find(type, key, this.namesOf(type));

    if (found !== null) {
      this.entries.set(entryId(type, key), found);
    }

    return new Reference(type, key);
  }

  /** The fields as a program gives them: a link is the key of its record. */
  private plain(entry: Entry): Fields {
    return Object.fromEntries([...entry.fields].map(([name, value]) => [name, value instanceof Reference ? this.key(value) : value]));
  }

  private key({ type, key }: Reference): number | string {
    return this.ground.schema.types[type]?.key.type === 'integer' && /^\d+$/.test(key) ? Number(key) : key;
  }
}

interface Paged {
  readonly [name: string]: Value;
  readonly items: readonly Value[];
  readonly end: string | null;
  readonly more: boolean;
}

const NOWHERE: DraftList = { prepend: () => undefined, append: () => undefined, remove: () => undefined };

function isMatched(what: string, args: Readonly<Record<string, unknown>>, matches: Matches | undefined): boolean {
  if (matches === undefined && Object.keys(args).length > 0) {
    throw new Error(`${what} has arguments: say by a function which of them you mean.`);
  }

  return matches?.(args) ?? true;
}

/** What a field has when nobody has given it: null, if it may be so, and no records. */
function nothing({ many, one, paged, schema }: SchemaField): Value | undefined {
  if (many !== undefined) {
    return paged === true ? { items: [], end: null, more: false } : [];
  }

  return one !== undefined || mayBeNull(schema) ? null : undefined;
}

function mayBeNull(schema: unknown): boolean {
  if (typeof schema !== 'object' || schema === null) {
    return schema === true;
  }

  const { type, enum: choices, anyOf: ways } = schema as { type?: unknown; enum?: unknown; anyOf?: unknown };

  return [type].flat().includes('null') || (Array.isArray(choices) && choices.includes(null)) || (Array.isArray(ways) && ways.some(mayBeNull));
}

const known = new WeakMap<Plan, ReadonlyMap<string, ReadonlySet<string>>>();

function namesOf(plan: Plan): ReadonlyMap<string, ReadonlySet<string>> {
  let names = known.get(plan);

  if (names === undefined) {
    const found = new Map<string, Set<string>>();
    const visit = ({ type, values, links }: Plan): void => {
      const own = found.get(type) ?? new Set<string>();
      found.set(type, own);
      [...values, ...links.keys()].forEach((name) => own.add(name));
      links.forEach(({ plan: inner }) => {
        if (inner !== null) {
          visit(inner);
        }
      });
    };
    visit(plan);
    known.set(plan, (names = found));
  }

  return names;
}

function base(name: string): string {
  return name.replace(/~.*$/, '');
}

function isList(value: Value): value is readonly Value[] {
  return Array.isArray(value);
}
