import type { DeltaAnswer, FullAnswer, Json, SameAnswer, SentRecord } from './protocol.js';

/** A place where another record stands. It is a class, so no data of a project can look like it. */
export class Reference {
  constructor(
    readonly type: string,
    readonly key: string,
  ) {}
}

/** Data of an answer, where the pointers have become references and the values met more than once are put in their places. */
export type Value = null | boolean | number | string | Reference | readonly Value[] | { readonly [name: string]: Value };

export interface Entry {
  readonly type: string;
  readonly key: string;
  readonly fields: ReadonlyMap<string, Value>;
  readonly hidden: ReadonlySet<string>;
}

/** What the client has got for one portion: exactly what the server would give it anew. */
export interface Content {
  readonly root: Value;
  readonly entries: ReadonlyMap<string, Entry>;
  readonly mark: string | null;
  readonly topics: readonly string[];
  readonly end: string | null;
  readonly more: boolean;
}

/** The answer does not follow from what the client has: only a full one can help. */
export class BrokenAnswer extends Error {
  override readonly name = 'BrokenAnswer';
}

export function entryId(type: string, key: string): string {
  return `${type} ${key}`; // there is no space in the name of a type
}

/** @throws BrokenAnswer */
export function applied(before: Content | null, answer: FullAnswer | DeltaAnswer | SameAnswer): Content {
  if (answer.kind === 'full') {
    const read = new Answered(answer.refs);

    return { ...tail(answer), root: read.value(answer.root), entries: read.entries(new Map()) };
  }

  if (!['delta', 'same'].includes(answer.kind)) {
    throw new Error(`The server has answered "${answer.kind}", which this version of the client does not know.`); // to ask anew would not help
  }

  if (before === null) {
    throw new BrokenAnswer(`The server has answered "${answer.kind}" to who has nothing yet.`);
  }

  if (answer.kind === 'same') {
    return before.mark === answer.mark ? before : { ...before, mark: answer.mark };
  }

  const read = new Answered(answer.refs);
  const entries = new Map(before.entries);

  for (const [type, key] of answer.gone) {
    entries.delete(entryId(type, key));
  }

  return {
    ...tail(answer),
    root: answer.root === undefined ? before.root : read.value(answer.root),
    entries: read.entries(entries),
  };
}

function tail(answer: FullAnswer | DeltaAnswer): Pick<Content, 'mark' | 'topics' | 'end' | 'more'> {
  return { mark: answer.mark, topics: answer.topics, end: answer.end ?? null, more: answer.more ?? false };
}

class Answered {
  private readonly met = new Map<number, Value>();

  constructor(private readonly refs: readonly SentRecord[]) {}

  /** Adds the records of the answer to those the client has. */
  entries(entries: Map<string, Entry>): Map<string, Entry> {
    for (const { t: type, k: key, v: fields, x: hidden = [] } of this.refs) {
      if (type === undefined || key === undefined) {
        continue; // a value: it is put where it is met
      }

      const id = entryId(type, key);

      if (fields !== undefined) {
        entries.set(id, { type, key, fields: this.fields(fields), hidden: new Set(hidden) });
      } else if (!entries.has(id)) {
        throw new BrokenAnswer(`The server thinks that the client has ${id}.`);
      }
    }

    return entries;
  }

  value(sent: Json): Value {
    if (isList(sent)) {
      return sent.map((one) => this.value(one));
    }

    if (sent === null || typeof sent !== 'object') {
      return sent;
    }

    const names = Object.keys(sent);
    const only = names.length === 1 && names[0] !== undefined && /^\$+$/.test(names[0]) ? names[0] : null;

    if (only === '$') {
      return this.pointed(sent.$);
    }

    // data of a project that look like a pointer came with one more "$"
    return only === null ? Object.fromEntries(this.fields(sent)) : { [only.slice(1)]: this.value(sent[only] as Json) };
  }

  private fields(sent: Json): Map<string, Value> {
    const fields = new Map<string, Value>();

    for (const [name, one] of Object.entries(sent as object)) {
      if (name === '__proto__') {
        console.warn('sync: a field with the name "__proto__" is passed over.');
      } else {
        fields.set(name, this.value(one as Json));
      }
    }

    return fields;
  }

  private pointed(number: Json | undefined): Value {
    const sent = typeof number === 'number' ? this.refs[number] : undefined;

    if (typeof number !== 'number' || sent === undefined) {
      throw new BrokenAnswer(`There is no number ${JSON.stringify(number)} in the answer.`);
    }

    let value = this.met.get(number);

    if (value === undefined) {
      value = sent.t !== undefined && sent.k !== undefined ? new Reference(sent.t, sent.k) : this.value(sent.v as Json);
      this.met.set(number, value);
    }

    return value;
  }
}

function isList(value: Json): value is readonly Json[] {
  return Array.isArray(value);
}
