import { entryId } from './content.js';
import type { Ids } from './ids.js';
import type { Json } from './protocol.js';
import type { SchemaCommand } from './schema.js';

/** What a command does with a record. */
export type Role = 'creates' | 'changes' | 'mentions';

export interface KeyArgument {
  readonly type: string;
  readonly key: string;
  readonly role: Role;
}

/** The records a command deals with, by its arguments as they are sent. */
export function keyArguments({ keys = {} }: SchemaCommand, args: Readonly<Record<string, Json>>): KeyArgument[] {
  return Object.entries(keys).flatMap(([name, { keyOf, newKey, reference }]) => {
    const type = (newKey ?? keyOf) as string; // one of the two always is
    const role: Role = newKey !== undefined ? 'creates' : reference === true ? 'mentions' : 'changes';

    return ([args[name] ?? []].flat() as string[]).map((key) => ({ type, key, role }));
  });
}

/** What a command deals with, by the roles: one without keys deals with its own name. */
export function touched(name: string, keys: readonly KeyArgument[], ids: Ids): ReadonlyMap<string, Role> {
  const roles = new Map<string, Role>();

  for (const { type, key, role } of keys) {
    const id = entryId(type, ids.real(key));

    if ((roles.get(id) ?? 'mentions') === 'mentions') {
      roles.set(id, role);
    }
  }

  return roles.size === 0 ? new Map([[name, 'changes']]) : roles;
}

/** Whether the later command must wait for the earlier one: the server keeps the same rule. */
export function areLinked(earlier: ReadonlyMap<string, Role>, later: ReadonlyMap<string, Role>): boolean {
  return [...later].some(([id, role]) => earlier.get(id) === 'creates' || (earlier.get(id) === 'changes' && role !== 'mentions'));
}
