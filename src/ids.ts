import { entryId } from './content.js';

const TEMPORARY = 'tmp_';

export function isTemporary(key: unknown): key is string {
  return typeof key === 'string' && key.startsWith(TEMPORARY);
}

/** 128 random bits in 22 letters. */
export function randomId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));

  return btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '');
}

export function temporaryId(): string {
  return TEMPORARY + randomId();
}

/** A UUID of version 7: those made later are greater. */
export function uuid(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const time = Date.now();

  for (let index = 0; index < 6; index++) {
    bytes[index] = Math.floor(time / 2 ** (40 - index * 8)) % 256;
  }

  bytes[6] = ((bytes[6] as number) % 16) + 0x70;
  bytes[8] = ((bytes[8] as number) % 64) + 0x80;
  const text = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

  return [text.slice(0, 8), text.slice(8, 12), text.slice(12, 16), text.slice(16, 20), text.slice(20)].join('-');
}

/** What the server has called the records this client has named first. */
export class Ids {
  private readonly pairs = new Map<string, string>();
  private readonly names = new Map<string, string>();

  add(type: string, temporary: string, real: string): void {
    this.pairs.set(temporary, real);
    this.names.set(entryId(type, real), temporary);
  }

  /** The key by which the server knows the record; the same one, when it does not yet. */
  real(key: string): string {
    return this.pairs.get(key) ?? key;
  }

  /** By what the screen has known the record from the beginning: a row of a list must not become another one. */
  first(type: string, key: string): string {
    return this.names.get(entryId(type, key)) ?? key;
  }
}
