import type { Json } from './protocol.js';
import type { Schema } from './schema.js';
import type { SentArguments } from './selection.js';
import type { PackedContent } from './packed.js';
import type { OpenStorage } from './storage.js';

const DAY = 86_400_000;
const LONGEST = 30 * DAY;
const MOST = 200;

/** A part of a read as it lies in a storage. */
export interface KeptPart {
  readonly [name: string]: Json;
  readonly after: string | null;
  readonly until: string | null;
  readonly size: number | null;
  /** The order in which the parts were asked for. */
  readonly rank: number;
  readonly horizon: { readonly since: number; readonly waiting: readonly number[] };
  readonly content: PackedContent;
}

/** By what a read is found: the same question is the same data. */
export interface Question {
  readonly name: string;
  readonly args: SentArguments;
  readonly select: Json;
  readonly size: number | null;
}

/** What was read, to be shown before the server has answered, and without a connection. */
export class Shelf {
  private readonly schema: string;

  constructor(
    private readonly opened: Promise<OpenStorage>,
    /** Fails when the storage was given to somebody else. */
    private readonly client: () => Promise<string>,
    { types, reads }: Schema,
  ) {
    this.schema = digest(JSON.stringify([types, reads])); // a front with another schema must not meet data of this one
  }

  async load(question: Question): Promise<readonly KeptPart[]> {
    const key = this.key(question);

    return this.quietly([], (opened) => opened.change(async (tables) => {
      const parts = await tables.get('reads', key);

      if (parts !== undefined) {
        await tables.put('uses', key, Date.now());
      }

      return (parts ?? []) as unknown as readonly KeptPart[];
    }));
  }

  /** @param parts none: the data are not for this user any more */
  async save(question: Question, parts: readonly KeptPart[]): Promise<void> {
    const key = this.key(question);
    await this.quietly(undefined, async (opened) => {
      const client = await this.client();
      await opened.change(async (tables) => {
        if ((await tables.get('meta', 'client')) !== client) {
          return; // it was cleared: another user may be here
        }

        if (parts.length === 0) {
          await tables.delete('reads', key);
          await tables.delete('uses', key);
        } else {
          await tables.put('reads', key, parts);
          await tables.put('uses', key, Date.now());
        }
      });
    });
  }

  /** Forgets what nobody has looked at for long. */
  async tidy(): Promise<void> {
    await this.quietly(undefined, (opened) => opened.change(async (tables) => {
      const uses = [...(await tables.all('uses'))].sort(([, one], [, another]) => (another as number) - (one as number));

      for (const [key] of uses.filter(([, at], index) => index >= MOST || (at as number) < Date.now() - LONGEST)) {
        await tables.delete('reads', key);
        await tables.delete('uses', key);
      }
    }));
  }

  private key({ name, args, select, size }: Question): string {
    return JSON.stringify([this.schema, name, Object.entries(args).sort(([one], [another]) => (one < another ? -1 : 1)), select, size]);
  }

  /** Without a storage everything goes on, only slower. */
  private async quietly<Result>(otherwise: Result, work: (opened: OpenStorage) => Promise<Result>): Promise<Result> {
    try {
      return await work(await this.opened);
    } catch (error) {
      console.warn('sync: the storage does not keep what was read.', error);

      return otherwise;
    }
  }
}

/** 64 bits by which a text is known (FNV-1a). */
function digest(text: string): string {
  let hash = 0xcbf29ce484222325n;

  for (const byte of new TextEncoder().encode(text)) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  }

  return hash.toString(36);
}
