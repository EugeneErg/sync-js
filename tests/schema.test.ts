import { expect, it } from 'vitest';
import { sentArguments } from '../src/schema.js';

it('sends the keys of records as texts, and nothing else', () => {
  expect(sentArguments({ book: 1, books: [1, 2], author: 'a', none: null, no: undefined, count: 3 }, { keys: { book: {}, books: {}, author: {}, none: {}, no: {} } })).toEqual({ book: '1', books: ['1', '2'], author: 'a', none: null, count: 3 });
});
