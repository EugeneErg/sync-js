import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { applied } from '../src/content.js';
import { hasMore, many, repeat, WrongRead } from '../src/index.js';
import type { FullAnswer, PortionAnswer } from '../src/protocol.js';
import { planned, type Selection } from '../src/selection.js';
import { kept, listed, shown } from '../src/view.js';
import { schema } from './shop.js';

const answer = (story: string, step = 0): FullAnswer =>
  (JSON.parse(readFileSync(new URL(`./protocol/${story}.json`, import.meta.url), 'utf8')) as { steps: { response: { reads: { p: PortionAnswer } } }[] }).steps[step]?.response.reads.p as FullAnswer;
const view = (story: string, type: string, selection: Selection, step = 0): readonly unknown[] => shown(applied(null, answer(story, step)), planned(schema, type, selection));

describe('a selection', () => {
  it('goes as the protocol wants it', () => {
    expect(planned(schema, 'book', {
      title: true,
      author: { name: true },
      reviews: many({ limit: 3, args: { rating: 5, no: undefined } }, { text: true }),
      'reviews~2': many({}, { rating: true }),
      editions: { year: true },
    }).sent).toEqual({
      title: true,
      author: { select: { name: true } },
      reviews: { args: { rating: 5 }, page: { size: 3 }, select: { text: true } },
      'reviews~2': { field: 'reviews', page: { size: 50 }, select: { rating: true } },
      editions: { select: { year: true } },
    });
    expect(planned(schema, 'comment', { replies: repeat({ limit: 500, total: 9 }), parent: repeat({ total: 3 }) }).sent).toEqual({
      replies: { page: { size: 200 }, repeat: 9 },
      parent: { repeat: 3 },
    });
  });

  it.each<[string, string, Selection, string]>([
    ['a type', 'shop', {}, 'There is no type "shop" in the schema.'],
    ['a field', 'book', { titel: true }, 'There is no field "titel" of "book" in the schema.'],
    ['a value with fields', 'book', { title: {} }, '"title" of "book" is a value: write true.'],
    ['a value twice', 'book', { 'title~2': true }, '"title~2" of "book" is a value: write true.'],
    ['a link without fields', 'book', { author: true }, '"author" of "book" is a link: choose its fields.'],
    ['many of one', 'book', { author: many({}, {}) }, '"author" of "book" is a link to one record.'],
    ['pages where there are none', 'book', { editions: many({ limit: 5 }, {}) }, '"editions" of "book" has no pages.'],
    ['a tree of others', 'book', { reviews: repeat({ total: 5 }) }, '"reviews" of "book" leads to "review": only a link to the same type is repeated.'],
  ])('is refused: %s', (_, type, selection, message) => {
    expect(() => planned(schema, type, selection)).toThrow(new WrongRead(message));
  });
});

describe('the view', () => {
  it('has the key, the version and what was chosen', () => {
    expect(view('03-hidden-field', 'book', { cost: true }, 1)).toEqual([{ $key: '3', $pending: false, id: 3, revision: 4, cost: '2.00' }]);
  });

  it('leaves a hidden field without a value', () => {
    const [book] = view('03-hidden-field', 'book', { cost: true }) as Record<string, unknown>[];

    expect(book).toHaveProperty('cost');
    expect(book?.cost).toBeUndefined();
  });

  it('gives hidden links without a value, and a text key as it is', () => {
    const sent: FullAnswer = { kind: 'full', root: [{ $: 0 }, { $: 1 }, null], refs: [{ t: 'book', k: '1', v: { revision: 1, editions: [{ $: 2 }], author: { $: 3 } } }, { t: 'book', k: '2', v: { revision: 1 }, x: ['editions', 'author'] }, { t: 'edition', k: 'a-1', v: { year: 1965 } }, { t: 'author', k: '9' }], mark: null, topics: [] };
    const before = applied(null, { ...sent, refs: sent.refs.map((one) => (one.k === '9' ? { ...one, v: {} } : one)) });
    const entries = new Map([...before.entries].filter(([id]) => id !== 'author 9'));

    expect(shown({ ...before, entries }, planned(schema, 'book', { editions: { year: true }, author: { name: true } }))).toEqual([
      { $key: '1', $pending: false, id: 1, revision: 1, editions: [{ $key: 'a-1', $pending: false, id: 'a-1', year: 1965 }], author: null },
      { $key: '2', $pending: false, id: 2, revision: 1, editions: undefined, author: undefined },
    ]);
  });

  it('shows a tree, and where there is more of it', () => {
    const [first, second] = view('16-tree', 'comment', { text: true, replies: repeat({ limit: 5, total: 2 }) }, 1) as { text: string; replies: { text: string; replies: unknown[] }[] }[];

    expect(first?.replies.map(({ text }) => text)).toEqual(['re: first', 're: first again']);
    expect(hasMore(first?.replies ?? [])).toBe(false);
    expect(hasMore(first?.replies[0]?.replies ?? [])).toBe(true);
    expect([second?.replies, hasMore(second?.replies ?? [])]).toEqual([[], true]);
  });

  it('cuts a circle where a record would stand inside of itself', () => {
    const [root] = view('17-tree-cycle', 'comment', { 'replies~2': many({ limit: 5 }, { text: true, replies: repeat({ limit: 5, total: 100 }) }) }) as { 'replies~2': unknown[] }[];
    const texts = (list: readonly unknown[]): unknown[] => (list as { text: string; replies: unknown[] }[]).map(({ text, replies }) => [text, ...texts(replies)]);

    expect(texts(root?.['replies~2'] ?? [])).toEqual([['re: first', ['re: re: first', ['deep', ['first', ['re: first'], ['re: first again']]]]], ['re: first again']]);
  });

  it('cuts a circle of a chain', () => {
    const content = applied(null, { kind: 'full', root: { $: 0 }, refs: [{ t: 'comment', k: '1', v: { parent: { $: 1 } } }, { t: 'comment', k: '2', v: { parent: { $: 0 } } }], mark: null, topics: [] });

    expect(shown(content, planned(schema, 'comment', { parent: repeat({ total: 9 }) }))).toEqual([{ $key: '1', $pending: false, id: 1, parent: { $key: '2', $pending: false, id: 2, parent: { $key: '1', $pending: false, id: 1, parent: undefined } } }]);
  });

  it('tells a cut chain from the root', () => {
    const cut = view('18-chain', 'comment', { 'parent~2': { text: true, parent: repeat({ total: 1 }) } });
    const root = view('18-chain', 'comment', { text: true, parent: repeat({ total: 9 }) }, 2);

    expect(cut).toEqual([{ $key: '6', $pending: false, id: 6, 'parent~2': { $key: '5', $pending: false, id: 5, text: 're: re: first', parent: { $key: '3', $pending: false, id: 3, text: 're: first', parent: undefined } } }]);
    expect(root).toHaveProperty('0.parent.parent.parent.parent', null);
  });

  it('makes a record met by many paths once', () => {
    const content = applied(null, { kind: 'full', root: [{ $: 0 }, { $: 1 }], refs: [{ t: 'book', k: '1', v: { revision: 1, author: { $: 2 } } }, { t: 'book', k: '2', v: { revision: 1, author: { $: 2 } } }, { t: 'author', k: '7', v: { name: 'Herbert' } }], mark: null, topics: [] });
    const [one, two] = shown(content, planned(schema, 'book', { author: { name: true } }));

    expect(one?.author).toBe(two?.author);
    expect(Object.isFrozen(one?.author)).toBe(true);
  });
});

describe('what has not changed', () => {
  const before = [{ $key: '1', a: { x: 1 } }, { $key: '2', a: { x: 2 } }] as const;

  it('stays the same object', () => {
    expect(kept(before, structuredClone(before))).toBe(before);
    expect(kept({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] })).toEqual({ a: [1, { b: 2 }] });
  });

  it('is found by its key, wherever it stands now', () => {
    const now = kept(before, [{ $key: '0', a: { x: 0 } }, ...structuredClone(before)]);

    expect(now[1]).toBe(before[0]);
    expect(now[2]).toBe(before[1]);
  });

  it('is kept inside of what has', () => {
    const list = [{ $key: '1', a: { x: 1 }, b: 1 }];
    const now = kept(list, [{ $key: '1', a: { x: 1 }, b: 2 }]);

    expect(now).toEqual([{ $key: '1', a: { x: 1 }, b: 2 }]);
    expect(now[0]?.a).toBe(list[0]?.a);
  });

  it.each<[string, unknown, unknown]>([
    ['a field less', { a: 1, b: 2 }, { a: 1 }],
    ['another field', { a: undefined }, { b: undefined }],
    ['a list of another length', [1, 2], [1]],
    ['a list and an object', [1], { 0: 1 }],
    ['an object and a list', { 0: 1 }, [1]],
    ['an object and nothing', { a: 1 }, null],
    ['another order', [1, 2], [2, 1]],
  ])('does not hide a change: %s', (_, old, now) => {
    expect(kept(old, now)).toEqual(now);
    expect(kept(old, now)).not.toBe(old);
  });

  it('does not hide that a list has more', () => {
    const list = listed([1], false);

    expect(hasMore(kept(list, listed([1], true)))).toBe(true);
    expect(hasMore([1])).toBe(false);
  });
});
