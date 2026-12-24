import type { Json } from './protocol.js';

/** The parts of sync.schema.json the client needs; the server writes this file by `sync:schema`. */
export interface Schema {
  readonly protocol: number;
  readonly types: Readonly<Record<string, SchemaType>>;
  readonly reads: Readonly<Record<string, SchemaRead>>;
  readonly limits: { readonly page: number };
}

export interface SchemaType {
  readonly key: { readonly name: string; readonly type: string };
  readonly version?: { readonly name: string };
  readonly fields: Readonly<Record<string, SchemaField>>;
}

/** A value, a link to one record, or a link to many. */
export interface SchemaField extends SchemaArguments {
  readonly schema?: unknown;
  readonly one?: string;
  readonly many?: string;
  readonly paged?: boolean;
}

export interface SchemaRead extends SchemaArguments {
  readonly returns: string;
  readonly list?: boolean;
  readonly paged?: boolean;
}

export interface SchemaArguments {
  readonly keys?: Readonly<Record<string, unknown>>;
}

/** What a program has asked for is not in the schema: a mistake of its code. */
export class WrongRead extends Error {
  override readonly name = 'WrongRead';
}

/** The arguments as they go: the key of a record is a string there, whatever it is in the program. */
export function sentArguments(given: Readonly<Record<string, unknown>>, { keys = {} }: SchemaArguments): Record<string, Json> {
  const sent: Record<string, Json> = {};

  for (const [name, value] of Object.entries(given)) {
    if (value !== undefined) {
      sent[name] = (name in keys ? textKeys(value) : value) as Json;
    }
  }

  return sent;
}

function textKeys(value: unknown): unknown {
  return Array.isArray(value) ? value.map(textKeys) : typeof value === 'number' ? String(value) : value;
}
