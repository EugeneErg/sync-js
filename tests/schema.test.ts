import { expect, it } from 'vitest';
import { sentArguments } from '../src/schema.js';

import { Horizon } from '../src/horizon.js';
it('sends the keys of records as texts, and nothing else', () => {
  expect(sentArguments({ book: 1, books: [1, 2], author: 'a', none: null, no: undefined, count: 3 }, { keys: { book: {}, books: {}, author: {}, none: {}, no: {} } })).toEqual({ book: '1', books: ['1', '2'], author: 'a', none: null, count: 3 });
});

it('knows which commands the data hold', () => {
  const horizon = new Horizon({ client: 'a', since: 5, waiting: [3, 4] }, [{ seq: 4, status: 'done', ids: {}, result: null, topics: [] }, { seq: 8, status: 'done', ids: {}, result: null, topics: [] }]);

  expect([1, 2, 3, 4, 5, 6, 7, 8, 9].filter((seq) => horizon.has(seq))).toEqual([1, 2, 4, 5, 8]);
  expect(new Horizon(null).has(1)).toBe(false);
});
