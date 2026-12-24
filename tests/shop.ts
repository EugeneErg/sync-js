import { readFileSync } from 'node:fs';
import type { Schema } from '../src/index.js';

/** The world of the protocol tests, for TypeScript. */
export interface Shop {
  types: {
    book: {
      key: { id: number };
      version: { revision: number };
      fields: { title: string; cost: string | undefined; summary: string; price: { amount: string; currency: string }; extra: unknown };
      one: { author: 'author' };
      many: { reviews: { type: 'review'; args: { rating?: number | null } }; editions: { type: 'edition' } };
    };
    author: { key: { id: number }; fields: { name: string }; one: { best: 'book' } };
    review: { key: { id: number }; fields: { text: string; rating: number } };
    edition: { key: { id: string }; fields: { year: number } };
    comment: { key: { id: number }; fields: { text: string }; one: { parent: 'comment' }; many: { replies: { type: 'comment' } } };
  };
  reads: {
    books: { returns: 'book'; list: true; args: { genre?: string | null } };
    book: { returns: 'book'; args: { id: number } };
    authors: { returns: 'author'; list: true };
    comments: { returns: 'comment'; list: true };
  };
  commands: {
    createBook: { args: { id: string; title: string; author?: number | string | null } };
    renameBook: { args: { id: number | string; title: string } };
    reviseBook: { args: { id: number | string } };
    joinBooks: { args: { ids: (number | string)[] } };
    continueBook: { args: { id: number | string; after: number | string } };
    createReview: { args: { id: string; book: number | string; text: string } };
    createEdition: { args: { id: string; book: number | string; year: number } };
    countBooks: { result: number };
    closeShop: object;
  };
}

export const schema = JSON.parse(readFileSync(new URL('./protocol/schema.json', import.meta.url), 'utf8')) as Schema;
