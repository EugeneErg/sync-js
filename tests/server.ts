import type { AskedPortion, Json, PortionAnswer } from '../src/protocol.js';

export interface Book {
  readonly id: number;
  readonly title: string;
}

interface Asked {
  readonly headers: Headers;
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

  readonly fetch = async (_: unknown, init?: RequestInit): Promise<Response> => {
    const asked: Asked = { headers: new Headers(init?.headers), reads: (JSON.parse(init?.body as string) as Asked).reads };
    this.requests.push(asked);
    const trouble = this.troubles.shift();

    return trouble === undefined ? this.answer(asked) : trouble(asked);
  };

  answer({ reads }: Asked): Response {
    return Response.json({
      outcomes: null,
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
      refs: books.map(({ id, title }) => ({ t: 'book', k: String(id), v: { revision: 1, title } })),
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
