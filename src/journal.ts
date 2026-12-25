import { randomId } from './ids.js';
import type { KeyArgument } from './links.js';
import type { Json, Outcome, SentCommand } from './protocol.js';
import type { OpenStorage, Tables } from './storage.js';

/** A command as it lies in a storage. What goes to the server never changes. */
export interface KeptCommand {
  readonly id: string;
  readonly sent: SentCommand;
  readonly given: Readonly<Record<string, unknown>>;
  readonly keys: readonly KeyArgument[];
  /** When it went for the first time. */
  readonly sentAt: number | null;
  readonly outcome: Outcome | null;
  readonly endedAt: number | null;
}

/** What the storage has that this client may not know of. */
export interface News {
  readonly commands: readonly KeptCommand[];
  /** The numbers under which there is nothing any more. */
  readonly gone: readonly number[];
}

/** The storage does not belong to this client any more. */
export class Forgotten extends Error {
  override readonly name = 'Forgotten';
}

type Message = { readonly changed: readonly number[] } | { readonly cleared: true };

/** The commands in a storage: one numbering and one queue for all the windows. */
export class Journal {
  /** Every command up to this number is known to the client, or is not there. */
  last = 0;
  client = '';
  private readonly opened: Promise<OpenStorage>;
  /** What is done with the storage goes one after another. */
  private chain: Promise<unknown>;

  /**
   * @param told    what was changed by others, and by itself
   * @param cleared another window has cleared the storage
   */
  constructor(
    opened: Promise<OpenStorage>,
    remembered: number,
    private readonly told: (news: News) => void,
    cleared: () => void,
  ) {
    this.opened = opened;
    this.chain = this.open(remembered);
    void opened.then((storage) => {
      storage.listen((message) => {
        const heard = message as Message;

        if ('cleared' in heard) {
          cleared();
        } else {
          void this.next(() => this.look(heard.changed)).catch(warn);
        }
      });
    });
  }

  /** Everything given before is done. */
  async settled(): Promise<void> {
    await this.next(() => Promise.resolve());
  }

  /**
   * Gives a number to a command.
   *
   * @param make     what goes to the server, when the number is known
   * @param replaces the number of the one whose place it takes, if it was not sent
   *
   * @returns the number, and whether it has taken the place
   */
  add(make: (seq: number) => KeptCommand, replaces: () => number | null): Promise<{ readonly seq: number; readonly isReplaced: boolean }> {
    return this.next(async () => {
      const work = async (tables: Tables): Promise<{ readonly command: KeptCommand; readonly missed: readonly KeptCommand[]; readonly replaced: number | null }> => {
        await this.own(tables);
        const seq = (((await tables.get('meta', 'last')) ?? 0) as number) + 1;
        const missed = commands(await tables.all('commands', this.last));
        const old = replaces();
        const replaced = old !== null && isFree(await kept(tables, old)) ? old : null;
        const command = make(seq);

        if (replaced !== null) {
          await tables.delete('commands', replaced);
        }

        await put(tables, command);
        await tables.put('meta', 'last', seq);

        return { command, missed, replaced };
      };
      const storage = await this.opened;
      const done = await storage.change(work).catch(async (error: unknown) => {
        if (error instanceof Forgotten) {
          throw error;
        }

        // the actions of a user are worth more than what can be read again
        await storage.change(async (tables) => {
          await tables.clear('reads');
          await tables.clear('uses');
        });

        return storage.change(work);
      });
      const { seq } = done.command.sent;
      this.last = seq;
      this.told({ commands: [...done.missed, done.command], gone: [] });
      storage.tell({ changed: done.replaced === null ? [seq] : [done.replaced, seq] });

      return { seq, isReplaced: done.replaced !== null };
    });
  }

  /**
   * Marks the commands as sent.
   *
   * @returns the numbers of those that may go: the others are taken back or ended in another window
   */
  take(seqs: readonly number[]): Promise<readonly number[]> {
    return this.next(async () => {
      const storage = await this.opened;
      const first: number[] = [];
      const news = await storage.change(async (tables) => {
        await this.own(tables);

        for (const seq of seqs) {
          const command = await kept(tables, seq);

          if (command !== null && isFree(command)) {
            await put(tables, { ...command, sentAt: Date.now() });
            first.push(seq);
          }
        }

        return found(tables, seqs);
      });
      this.told(news);

      if (first.length > 0) {
        storage.tell({ changed: first });
      }

      return news.commands.filter(({ outcome }) => outcome === null).map(({ sent }) => sent.seq);
    });
  }

  /** What has become of the commands is final: the first word stays. */
  end(outcomes: readonly Outcome[]): Promise<void> {
    return this.next(async () => {
      const storage = await this.opened;
      const changed = await storage.change(async (tables) => {
        await this.own(tables);
        const ended: number[] = [];

        for (const outcome of outcomes) {
          const command = await kept(tables, outcome.seq);

          if (command?.outcome === null) {
            await put(tables, { ...command, outcome, endedAt: Date.now() });
            ended.push(outcome.seq);
          }
        }

        return ended;
      });

      if (changed.length > 0) {
        storage.tell({ changed });
      }
    });
  }

  /**
   * Removes a command that was not sent, or a refused one.
   *
   * @returns false when it is too late
   */
  remove(seq: number): Promise<boolean> {
    return this.next(async () => {
      const storage = await this.opened;
      const isRemoved = await storage.change(async (tables) => {
        const command = await kept(tables, seq);

        if (command === null || !(isFree(command) || command.outcome?.status === 'rejected')) {
          return false;
        }

        await tables.delete('commands', seq);

        return true;
      });

      if (isRemoved) {
        storage.tell({ changed: [seq] });
      }

      return isRemoved;
    });
  }

  /** Forgets everything of this user. */
  clear(): Promise<void> {
    return this.next(async () => {
      const storage = await this.opened;
      await storage.change(async (tables) => {
        await tables.clear('meta');
        await tables.clear('commands');
        await tables.clear('reads');
        await tables.clear('uses');
        await tables.clear('files');
      });
      storage.tell({ cleared: true });
    });
  }

  private async open(remembered: number): Promise<void> {
    const storage = await this.opened;
    const news = await storage.change(async (tables) => {
      this.client = ((await tables.get('meta', 'client')) ?? randomId()) as string;
      await tables.put('meta', 'client', this.client);
      this.last = ((await tables.get('meta', 'last')) ?? 0) as number;
      const all = commands(await tables.all('commands'));
      const old = all.filter(({ outcome, endedAt }) => outcome?.status === 'done' && (endedAt as number) < Date.now() - remembered);

      for (const { sent } of old) {
        await tables.delete('commands', sent.seq);
      }

      return { commands: all.filter((command) => !old.includes(command)), gone: [] };
    });
    this.told(news);
  }

  private async look(seqs: readonly number[]): Promise<void> {
    const storage = await this.opened;
    const { news, last } = await storage.change(async (tables) => {
      await this.own(tables);
      const { commands: changed, gone } = await found(tables, seqs.filter((seq) => seq <= this.last));

      return { news: { commands: [...changed, ...commands(await tables.all('commands', this.last))], gone }, last: ((await tables.get('meta', 'last')) ?? 0) as number };
    });
    this.last = last;
    this.told(news);
  }

  /** @throws Forgotten */
  private async own(tables: Tables): Promise<void> {
    if ((await tables.get('meta', 'client')) !== this.client) {
      throw new Forgotten('The storage was cleared.');
    }
  }

  private next<Result>(work: () => Promise<Result>): Promise<Result> {
    const result = this.chain.then(work);
    this.chain = result.catch(() => undefined);

    return result;
  }
}

export function warn(error: unknown): void {
  console.warn('sync: the storage has failed.', error);
}

function isFree(command: KeptCommand | null): boolean {
  return command?.sentAt === null && command.outcome === null;
}

async function kept(tables: Tables, seq: number): Promise<KeptCommand | null> {
  return ((await tables.get('commands', seq)) ?? null) as unknown as KeptCommand | null;
}

async function put(tables: Tables, command: KeptCommand): Promise<void> {
  await tables.put('commands', command.sent.seq, command as unknown as Json);
}

async function found(tables: Tables, seqs: readonly number[]): Promise<News> {
  const all = await Promise.all(seqs.map((seq) => kept(tables, seq)));

  return { commands: all.filter((command) => command !== null), gone: seqs.filter((_, index) => all[index] === null) };
}

function commands(rows: readonly (readonly [unknown, Json])[]): KeptCommand[] {
  return rows.map(([, command]) => command as unknown as KeptCommand);
}
