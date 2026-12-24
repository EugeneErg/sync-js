import type { AskedPortion, CommandsAnswer, Json, Known, Outcome, PortionAnswer, PortionError, SentCommand } from '../src/protocol.js';

export interface Book {
  readonly id: number;
  readonly title: string;
  readonly revision?: number;
}

interface Asked extends Partial<Known> {
  readonly path: string;
  readonly headers: Headers;
  readonly commands: readonly SentCommand[];
  readonly reads: Readonly<Record<string, AskedPortion>>;
}

/** A small server of books: gives them by pages, and tells when nothing has changed. */
export class Server {
  books: Book[] = [1, 2, 3, 4, 5].map((id) => ({ id, title: `Book ${String(id)}` }));
  readonly requests: Asked[] = [];
  /** What to do instead of answering, once for each. */
  readonly troubles: ((asked: Asked) => Response | Promise<Response>)[] = [];
  /** Instead of the usual answer to one portion. */
  portion: (asked: AskedPortion) => PortionAnswer | null = () => null;
  private readonly marks = new Map<string, string>();

  readonly fetch = async (url: unknown, init?: RequestInit): Promise<Response> => {
    const asked: Asked = { ...(JSON.parse(init?.body as string) as Asked), path: String(url).replace(/^.*\//, ''), headers: new Headers(init?.headers) };
    this.requests.push(asked);
    const trouble = this.troubles.shift();

    return trouble === undefined ? this.answer(asked) : trouble(asked);
  };

  /** What has become of the commands, by their numbers. */
  readonly journal = new Map<number, Outcome>();
  /** Instead of the usual end of a command. */
  command: (command: SentCommand) => PortionError | 'failed' | 'at work' | null = () => null;
  /** The commands that were called, in their order. */
  readonly called: string[] = [];
  private readonly ids = new Map<string, string>();

  answer(asked: Asked): Response {
    return asked.path === 'commands' ? Response.json(this.obeyed(asked)) : this.told(asked);
  }

  /** The numbers and the names of the commands that were sent, request by request. */
  sent(): string[][] {
    return this.requests.filter(({ path }) => path === 'commands').map(({ commands }) => commands.map(({ seq, name }) => `${String(seq)} ${name}`));
  }

  private obeyed({ commands }: Asked): CommandsAnswer {
    const outcomes: Outcome[] = [];
    const failed: { seq: number; error: PortionError }[] = [];

    for (const command of commands) {
      const { seq } = command;
      const end = this.journal.has(seq) ? null : this.command(command);

      if (end === 'failed') {
        failed.push({ seq, error: { code: 'internal', detail: 'It has failed.' } });
      } else if (end !== 'at work') {
        const outcome = this.journal.get(seq) ?? (end === null ? this.done(command) : { seq, status: 'rejected', error: end });
        this.journal.set(seq, outcome);
        outcomes.push(outcome);
      }
    }

    return { outcomes, failed };
  }

  private done({ seq, name, args }: SentCommand): Outcome {
    this.called.push(name);
    const { id, title = '' } = args as { id?: string; title?: string };
    const real = this.ids.get(id ?? '') ?? id;
    const ids: Record<string, string> = {};

    if (name === 'createBook') {
      const made = Math.floor(Math.max(0, ...this.books.map((book) => book.id))) + 1;
      this.books.push({ id: made, title });
      ids[id ?? ''] = String(made);
      this.ids.set(id ?? '', String(made));
    } else if (name === 'renameBook') {
      this.books = this.books.map((book) => (String(book.id) === real ? { ...book, title, revision: (book.revision ?? 1) + 1 } : book));
    }

    return { seq, status: 'done', ids, result: name === 'countBooks' ? this.books.length : null, topics: ['books'] };
  }

  private told({ reads, since, waiting = [] }: Asked): Response {
    return Response.json({
      outcomes: since === undefined ? null : [...this.journal.values()].filter(({ seq }) => seq > since || waiting.includes(seq)),
      reads: Object.fromEntries(Object.entries(reads).map(([name, asked]) => [name, this.portion(asked) ?? this.marked(asked)])),
    });
  }

  /** The bounds that were asked for by the last requests. */
  pages(from = 0): unknown[] {
    return this.requests.slice(from).map(({ reads }) => Object.values(reads).map(({ page }) => page));
  }

  private marked(asked: AskedPortion): PortionAnswer {
    const { page: { size, after, until } = { size: 100, after: undefined, until: undefined } } = asked;
    const within = this.books.filter(({ id }) => (after === undefined || id > Number(after)) && (until === undefined || id <= Number(until)));
    const books = within.slice(0, size);
    const content = {
      root: books.map((_, index): Json => ({ $: index })),
      refs: books.map(({ id, title, revision = 1 }) => ({ t: 'book', k: String(id), v: { revision, title } })),
      topics: ['books'],
      end: books.at(-1) === undefined ? null : String(books.at(-1)?.id),
      more: within.length > size,
    };
    const text = JSON.stringify(content);
    const known = [...this.marks].find(([, kept]) => kept === text)?.[0];

    if (known !== undefined && known === asked.mark) {
      return { kind: 'same', mark: known };
    }

    const mark = `m${String(this.marks.size + 1)}`;
    this.marks.set(mark, text);

    return { kind: 'full', mark, ...content };
  }
}
