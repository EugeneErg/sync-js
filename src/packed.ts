import { type Content, type Entry, entryId, Reference, type Value } from './content.js';
import type { Json } from './protocol.js';

/** Content as it lies in a storage: the links are {"$": [type, key]}. */
export interface PackedContent {
  readonly [name: string]: Json;
  readonly root: Json;
  readonly entries: readonly (readonly [type: string, key: string, fields: { readonly [name: string]: Json }, hidden: readonly string[]])[];
  readonly mark: string | null;
  readonly topics: readonly string[];
  readonly end: string | null;
  readonly more: boolean;
}

export function packed({ root, entries, mark, topics, end, more }: Content): PackedContent {
  return { root: pack(root), entries: [...entries.values()].map(({ type, key, fields, hidden }) => [type, key, Object.fromEntries([...fields].map(([name, value]) => [name, pack(value)])), [...hidden]] as const), mark, topics, end, more };
}

export function unpacked({ root, entries, mark, topics, end, more }: PackedContent): Content {
  return {
    root: unpack(root),
    entries: new Map(entries.map(([type, key, fields, hidden]): [string, Entry] => [entryId(type, key), { type, key, fields: new Map(Object.entries(fields).map(([name, value]) => [name, unpack(value)])), hidden: new Set(hidden) }])),
    mark,
    topics,
    end,
    more,
  };
}

function pack(value: Value): Json {
  if (value === null || typeof value !== 'object') {
    return value;
  }

  if (value instanceof Reference) {
    return { $: [value.type, value.key] };
  }

  if (Array.isArray(value)) {
    return (value as readonly Value[]).map(pack);
  }

  // data of a project that look like a link get one more "$"
  return Object.fromEntries(Object.entries(value).map(([name, one]) => [/^\$+$/.test(name) ? `$${name}` : name, pack(one)]));
}

function unpack(value: Json): Value {
  if (value === null || typeof value !== 'object') {
    return value;
  }

  if (Array.isArray(value)) {
    return (value as readonly Json[]).map(unpack);
  }

  const { $: link } = value as { readonly $?: readonly [string, string] };

  return link === undefined ? Object.fromEntries(Object.entries(value).map(([name, one]) => [/^\$+$/.test(name) ? name.slice(1) : name, unpack(one)])) : new Reference(...link);
}
