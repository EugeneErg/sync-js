import { afterEach, describe, expect, it, vi } from 'vitest';
import { applied, type Entry } from '../src/content.js';
import { affected, type Draft, type Ground } from '../src/effects.js';
import { hasMore, many, repeat } from '../src/index.js';
import type { FullAnswer } from '../src/protocol.js';
import { planned, type Selection } from '../src/selection.js';
import { shown } from '../src/view.js';
import { schema } from './shop.js';

const selection = { title: true, author: { name: true }, reviews: many({ limit: 2, args: { rating: 5 } }, { text: true }), 'reviews~2': many({}, { rating: true }), editions: { year: true } } satisfies Selection;
const page = (...items: number[]) => ({ items: items.map((one) => ({ $: one })), end: 'c', more: false });
const content = applied(null, {
  kind: 'full',
  root: [{ $: 0 }, { $: 1 }],
  refs: [
    { t: 'book', k: '1', v: { revision: 1, title: 'Dune', author: { $: 2 }, reviews: page(3), 'reviews~2': { ...page(3), more: true }, editions: [{ $: 4 }] } },
    { t: 'book', k: '2', v: { revision: 1, title: 'Solaris', author: null, reviews: page(), 'reviews~2': page(), editions: [] } },
    { t: 'author', k: '7', v: { name: 'Herbert' } },
    { t: 'review', k: '31', v: { text: 'Good', rating: 5 } },
    { t: 'edition', k: 'a', v: { year: 1965 } },
  ],
  mark: null,
  topics: [],
} satisfies FullAnswer);
const others = new Map<string, Entry>([['author 8', { type: 'author', key: '8', fields: new Map([['name', 'Lem']]), hidden: new Set() }], ['review 32', { type: 'review', key: '32', fields: new Map<string, string | number>([['text', 'Bad'], ['rating', 1]]), hidden: new Set() }]]);

interface Book {
  readonly $key: string;
  readonly $pending: boolean;
  readonly title: string;
  readonly author: { readonly name: string } | null;
  readonly reviews: readonly { readonly $key: string }[];
  readonly 'reviews~2': readonly { readonly $key: string }[];
  readonly editions: readonly { readonly $key: string }[];
}

const after = (effect: (draft: Draft) => void, given: Partial<Ground> = {}): readonly Book[] => {
  const plan = planned(schema, 'book', selection);
  const { content: now, pending } = affected(content, [{ name: 'test', args: {}, effect }], {
    schema, name: 'books', args: {}, plan, isList: true, isFirst: true, isLast: true, inside: null,
    find: (type, key, names) => { const entry = others.get(`${type} ${key}`); return entry !== undefined && names.every((name) => entry.fields.has(name)) ? entry : null; },
    ...given,
  });

  return shown(now, plan, { pending, first: (_, key) => key, inside: () => null }) as unknown as readonly Book[];
};
const keys = (list: readonly { readonly $key: string }[] | undefined): string[] | undefined => list?.map(({ $key }) => $key);

afterEach(() => { vi.restoreAllMocks(); });

describe('an effect', () => {
  it('leaves what the server has given as it was', () => {
    after((draft) => {
      draft.remove('book', 1);
      draft.update('book', 2, { title: 'x' });
    });

    expect(keys(after(() => undefined))).toEqual(['1', '2']);
    expect(after(() => undefined)[1]?.title).toBe('Solaris');
  });

  it('creates a record with what it is given, and nothing for the rest that may be so', () => {
    const [book] = after((draft) => {
      draft.create('book', 'tmp_1', { title: 'New', author: 8 });
      draft.read('books').prepend('tmp_1');
    });

    expect(book).toMatchObject({ $key: 'tmp_1', $pending: true, id: 'tmp_1', title: 'New', author: { $key: '8', name: 'Lem', $pending: false }, reviews: [], 'reviews~2': [], editions: [] });
  });

  it('gives links by their keys', () => {
    const [book] = after((draft) => { draft.update('book', 1, { author: null, editions: ['a'], reviews: [31, 32] }); });

    expect([book?.author, keys(book?.editions), keys(book?.reviews), keys(book?.['reviews~2'])]).toEqual([null, ['a'], ['31', '32'], ['31', '32']]);
  });

  it('shows nothing of a record that is not whole, until the server answers', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const books = after((draft) => {
      draft.create('book', 'tmp_1', {});
      draft.read('books').append('tmp_1');
    });

    expect(keys(books)).toEqual(['1', '2']);
    expect(warn).toHaveBeenCalledWith('sync: an effect has created a "book" without "title", so it is not shown until the server answers.');
  });

  it('changes what is here, by what was', () => {
    const books = after((draft) => {
      draft.update('book', 1, ({ title, author }) => ({ title: `${title as string} by ${String(author)}`, nothing: 1 }));
      draft.update('edition', 'a', { year: 1966 });
      draft.update('book', 9, { title: 'x' });
    });

    expect(books.map(({ title, $pending }) => [title, $pending])).toEqual([['Dune by 7', true], ['Solaris', false]]);
    expect(books[0]?.editions).toMatchObject([{ year: 1966, $pending: true }]);
  });

  it('gives the key of a text or of a new record as it is', () => {
    const seen: unknown[] = [];
    after((draft) => {
      draft.update('book', 1, { author: 'tmp_5' });
      draft.update('book', 1, ({ author }) => { seen.push(author); return {}; });
    });

    expect(seen).toEqual(['tmp_5']);
  });

  it('takes a record away from everywhere', () => {
    const books = after((draft) => {
      draft.remove('book', 2);
      draft.remove('author', 7);
      draft.remove('review', 31);
    });

    expect(keys(books)).toEqual(['1']);
    expect([books[0]?.author, books[0]?.reviews]).toEqual([null, []]);
  });

  it('moves a record in a list, and takes it out', () => {
    expect(keys(after((draft) => { draft.read('books').append(1); }))).toEqual(['2', '1']);
    expect(keys(after((draft) => { draft.read('books').prepend(2); }))).toEqual(['2', '1']);
    expect(keys(after((draft) => { draft.read('books').remove(1); }))).toEqual(['2']);
  });

  it('does not add where the end is not shown', () => {
    expect(keys(after((draft) => { draft.read('books').append(1); }, { isLast: false }))).toEqual(['1', '2']);
    expect(keys(after((draft) => { draft.read('books').prepend(2); }, { isFirst: false }))).toEqual(['1', '2']);
  });

  it('is of the read it names, with the arguments it chooses', () => {
    const remove = (name: string, matches?: (args: Readonly<Record<string, unknown>>) => boolean) => (draft: Draft): void => {
      const list = draft.read(name, matches);
      list.remove(1);
      list.append(1);
      list.prepend(1);
    };

    expect(keys(after(remove('others')))).toEqual(['1', '2']);
    expect(keys(after(remove('books'), { isList: false }))).toEqual(['1', '2']);
    expect(keys(after((draft) => { draft.read('books', ({ genre }) => genre === 'sf').remove(1); }, { args: { genre: 'sf' } }))).toEqual(['2']);
    expect(keys(after((draft) => { draft.read('books', ({ genre }) => genre === 'x').remove(1); }, { args: { genre: 'sf' } }))).toEqual(['1', '2']);
  });

  it('must choose when there are arguments', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    expect(keys(after((draft) => { draft.read('books').remove(1); }, { args: { genre: 'sf' } }))).toEqual(['1', '2']);
    expect(error.mock.calls[0]?.[1]).toEqual(new Error('the read "books" has arguments: say by a function which of them you mean.'));
  });

  it('changes the lists inside of a record', () => {
    const [book, other] = after((draft) => {
      const reviews = draft.list('book', 1, 'reviews', ({ rating }) => rating === undefined || rating === 5);
      reviews.prepend(32);
      draft.list('book', 1, 'editions').remove('a');
      draft.list('book', 2, 'reviews', ({ rating }) => rating === 5).append(32);
      draft.list('book', 9, 'reviews').append(32);
    });

    expect([keys(book?.reviews), keys(book?.['reviews~2']), book?.editions]).toEqual([['32', '31'], ['32', '31'], []]);
    expect([keys(other?.reviews), other?.['reviews~2']]).toEqual([['32'], []]);
    expect(hasMore(book?.['reviews~2'] ?? [])).toBe(true);
    expect(keys(after((draft) => { draft.list('book', 1, 'reviews', () => true).append(32); })[0]?.['reviews~2'])).toEqual(['31']);
  });

  it('passes by what this data do not show', () => {
    expect(keys(after((draft) => {
      draft.create('comment', 'tmp_1', { text: 'a' });
      draft.create('of the future', 'tmp_2', { text: 'a' });
      draft.update('book', 1, { editions: ['b'] });
    }))).toEqual(['1', '2']);
  });

  it('says what is not a list', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    after((draft) => { draft.list('book', 1, 'author').append(8); });
    after((draft) => { draft.list('shop', 1, 'books').append(8); });

    expect(error.mock.calls.map(([, told]) => (told as Error).message)).toEqual(['"author" of "book" is not a link to many.', '"books" of "shop" is not a link to many.']);
  });

  it('works for a tree', () => {
    const plan = planned(schema, 'comment', { text: true, parent: repeat({ total: 3 }), replies: repeat({ limit: 5, total: 9 }) });
    const tree = applied(null, { kind: 'full', root: [{ $: 0 }], refs: [{ t: 'comment', k: '1', v: { text: 'a', parent: null, replies: page() } }], mark: null, topics: [] });
    const { content: now } = affected(tree, [{ name: 'reply', args: {}, effect: (draft) => { draft.create('comment', 'tmp_1', { text: 'b', parent: 1 }); draft.list('comment', 1, 'replies').append('tmp_1'); } }], { schema, name: 'comments', args: {}, plan, isList: true, isFirst: true, isLast: true, inside: null, find: () => null });

    expect(shown(now, plan)).toMatchObject([{ text: 'a', replies: [{ $key: 'tmp_1', text: 'b', replies: [] }] }]);
  });

  it.each<[unknown, boolean]>([
    [{ type: ['string', 'null'] }, true],
    [{ enum: ['a', null] }, true],
    [{ anyOf: [{ type: 'string' }, { type: 'null' }] }, true],
    [true, true],
    [{ type: 'string' }, false],
    [{ enum: ['a'] }, false],
    [{ anyOf: [{ type: 'string' }] }, false],
    [null, false],
  ])('knows by the schema whether a field may be null: %j', (rules, mayBe) => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const small = { ...schema, types: { book: { key: { name: 'id', type: 'integer' }, fields: { title: { schema: rules } } } } };
    const plan = planned(small, 'book', { title: true });
    const { content: now } = affected({ ...content, root: [], entries: new Map() }, [{ name: 'a', args: {}, effect: (draft) => { draft.create('book', 5, {}); draft.read('books').append(5); } }], { schema: small, name: 'books', args: {}, plan, isList: true, isFirst: true, isLast: true, inside: null, find: () => null });

    expect(shown(now, plan).length).toBe(mayBe ? 1 : 0);
  });
});
