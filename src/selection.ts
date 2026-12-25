import type { Json, Selected } from './protocol.js';
import { type Schema, sentArguments, WrongRead } from './schema.js';

const DEFAULT_SIZE = 50;

export interface ManyOptions<Args = Readonly<Record<string, unknown>>> {
  /** How many to give at once, for a link with pages. */
  readonly limit?: number;
  readonly args?: Args;
}

/** A link to many with a size of its page or arguments. Made by {@link many}. */
export class Many<Select = Selection, Args = unknown> {
  constructor(
    readonly options: ManyOptions<Args>,
    readonly select: Select,
  ) {}
}

export interface RepeatOptions<Args = Readonly<Record<string, unknown>>> extends ManyOptions<Args> {
  /** How many records of the whole tree to give at most. */
  readonly total: number;
}

/** A link with the selection it stands in, again and again: a tree or a chain. Made by {@link repeat}. */
export class Repeat<Args = unknown> {
  constructor(readonly options: RepeatOptions<Args>) {}
}

/** `reviews: many({ limit: 3, args: { rating: 5 } }, { text: true })` */
export function many<const Select, const Args = Readonly<Record<string, never>>>(options: ManyOptions<Args>, select: Select): Many<Select, Args> {
  return new Many(options, select);
}

/** `replies: repeat({ limit: 10, total: 200 })` */
export function repeat<const Args = Readonly<Record<string, never>>>(options: RepeatOptions<Args>): Repeat<Args> {
  return new Repeat(options);
}

/** What a program chooses, before it is checked by the schema. A link asked for twice has names like "reviews~2". */
export interface Selection {
  readonly [name: string]: true | Selection | Many | Repeat;
}

/** A selection the schema knows, and how to show what comes by it. */
export interface Plan {
  readonly type: string;
  /** The name of the key, and whether it is an integer in the program. */
  readonly key: string;
  readonly isNumber: boolean;
  readonly version: string | null;
  readonly links: ReadonlyMap<string, LinkPlan>;
  readonly values: readonly string[];
  readonly sent: Readonly<Record<string, Selected>>;
  /** What the lists inside were asked for with, by the type and the name. */
  readonly arguments: ReadonlyMap<string, Readonly<Record<string, unknown>>>;
}

export interface LinkPlan {
  readonly isMany: boolean;
  /** null: the one it stands in, again */
  readonly plan: Plan | null;
}

/** What the pages of one list inside of a record are asked for by, apart from the read it stands in. */
export interface InnerPlan {
  /** The name of the list there. It is not the one the program has given: the same list may stand in its own records too. */
  readonly name: string;
  readonly plan: Plan;
  /** Of the records of the list. */
  readonly items: Plan;
  /** How many of them one page has. */
  readonly size: number;
}

/** @param name of a link with pages */
export function insideOf(owner: Plan, name: string): InnerPlan {
  const { args, page } = owner.sent[name] as Exclude<Selected, true>;
  const items = (owner.links.get(name) as LinkPlan).plan ?? owner; // in a tree they are as their owner is
  const field = name.replace(/~.*$/, '');
  const inner = `${field}~~`;
  const { size } = page as { readonly size: number };

  return {
    name: inner,
    items,
    size,
    plan: {
      ...owner,
      values: [],
      links: new Map([[inner, { isMany: true, plan: items }]]),
      sent: { [inner]: { field, ...(args === undefined ? {} : { args }), page: { size }, select: items.sent } },
      arguments: new Map([...items.arguments, [`${owner.type} ${inner}`, owner.arguments.get(`${owner.type} ${name}`) as Readonly<Record<string, unknown>>]]),
    },
  };
}

/** @throws WrongRead */
export function planned(schema: Schema, type: string, selection: Selection): Plan {
  const described = schema.types[type];

  if (described === undefined) {
    throw new WrongRead(`There is no type "${type}" in the schema.`);
  }

  const values: string[] = [];
  const links = new Map<string, LinkPlan>();
  const sent: Record<string, Selected> = {};
  const given = new Map<string, Readonly<Record<string, unknown>>>();

  for (const [name, chosen] of Object.entries(selection)) {
    const base = name.replace(/~.*$/, '');
    const field = described.fields[base];
    const target = field?.many ?? field?.one;
    const place = `"${name}" of "${type}"`;

    if (field === undefined) {
      throw new WrongRead(`There is no field ${place} in the schema.`);
    }

    if (target === undefined || chosen === true) {
      if (chosen !== true || target !== undefined || base !== name) {
        throw new WrongRead(target === undefined ? `${place} is a value: write true.` : `${place} is a link: choose its fields.`);
      }

      values.push(name);
      sent[name] = true;

      continue;
    }

    const isMany = field.many !== undefined;
    const options = chosen instanceof Many || chosen instanceof Repeat ? chosen.options : {};
    const inner = chosen instanceof Repeat ? null : planned(schema, target, chosen instanceof Many ? (chosen.select) : chosen);
    const args = sentArguments((options.args ?? {}) as Readonly<Record<string, unknown>>, field);

    if (chosen instanceof Repeat && target !== type) {
      throw new WrongRead(`${place} leads to "${target}": only a link to the same type is repeated.`);
    }

    if (chosen instanceof Many && !isMany) {
      throw new WrongRead(`${place} is a link to one record.`);
    }

    if (options.limit !== undefined && field.paged !== true) {
      throw new WrongRead(`${place} has no pages.`);
    }

    given.set(`${type} ${name}`, (options.args ?? {}) as Readonly<Record<string, unknown>>);
    inner?.arguments.forEach((one, place) => given.set(place, one));
    links.set(name, { isMany, plan: inner });
    sent[name] = {
      ...(base === name ? {} : { field: base }),
      ...(Object.keys(args).length === 0 ? {} : { args }),
      ...(field.paged === true ? { page: { size: Math.min(options.limit ?? DEFAULT_SIZE, schema.limits.page) } } : {}),
      ...(inner === null ? { repeat: (options as RepeatOptions).total } : { select: inner.sent }),
    };
  }

  return { type, key: described.key.name, isNumber: described.key.type === 'integer', version: described.version?.name ?? null, links, values, sent, arguments: given };
}

export type SentArguments = Readonly<Record<string, Json>>;
