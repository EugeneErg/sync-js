// Made by @eugene-erg/sync from the schema of the server: change that, and not this.

export type Money = {
  readonly amount: string;
  readonly currency: string;
};

/** What the server has. */
export interface Shop {
  types: {
    author: {
      key: { readonly id: number };
      fields: { readonly name: string };
      one: { best: 'book' };
    };
    book: {
      key: { readonly id: number };
      version: { readonly revision: number };
      fields: {
        readonly cost: string | undefined;
        readonly extra: unknown;
        readonly price: Money;
        readonly summary: string;
        readonly title: string;
      };
      one: { author: 'author' };
      many: {
        editions: { type: 'edition' };
        reviews: {
          type: 'review';
          args: { readonly rating?: number | null };
        };
      };
    };
    comment: {
      key: { readonly id: number };
      fields: { readonly text: string };
      one: { parent: 'comment' };
      many: { replies: { type: 'comment' } };
    };
    edition: {
      key: { readonly id: string };
      fields: { readonly year: number };
    };
    review: {
      key: { readonly id: number };
      fields: {
        readonly rating: number;
        readonly text: string;
      };
    };
  };
  reads: {
    authors: {
      returns: 'author';
      list: true;
    };
    book: {
      returns: 'book';
      args: { readonly id: number | string };
    };
    books: {
      returns: 'book';
      list: true;
      args: { readonly genre?: string | null };
    };
    broken: { returns: 'book' };
    comments: {
      returns: 'comment';
      list: true;
    };
    secrets: {
      returns: 'book';
      list: true;
    };
  };
  commands: {
    breakBook: { args: { readonly id: number | string } };
    breakShop: object;
    closeShop: object;
    continueBook: {
      args: {
        readonly id: number | string;
        readonly after: number | string;
      };
    };
    countBooks: { result: number };
    createBook: {
      args: {
        readonly id: string;
        readonly title: string;
        readonly author?: number | string | null;
      };
    };
    createEdition: {
      args: {
        readonly id: string;
        readonly book: number | string;
        readonly year: number;
      };
    };
    createReview: {
      args: {
        readonly id: string;
        readonly book: number | string;
        readonly text: string;
      };
    };
    dropBook: { args: { readonly id: number | string } };
    forget: object;
    forgetId: {
      args: {
        readonly id: string;
        readonly title: string;
        readonly author?: number | string | null;
      };
    };
    joinBooks: { args: { readonly ids: readonly (number | string)[] } };
    moveReview: {
      args: {
        readonly id: number | string;
        readonly to: number | string;
      };
    };
    renameBook: {
      args: {
        readonly id: number | string;
        readonly title: string;
      };
    };
    reviseBook: { args: { readonly id: number | string } };
    splitBook: {
      args: {
        readonly id: number | string;
        readonly first: string;
        readonly second: string;
      };
    };
  };
}
