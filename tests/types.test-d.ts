import { expect, expectTypeOf, it } from 'vitest';
import { createClient, type DataOf, many, repeat } from '../src/index.js';
import { schema, type Shop } from './shop.js';

const sync = createClient<Shop>({ schema });
type Data<R extends { state: { data: unknown } }> = NonNullable<R['state']['data']>;

it('gives what was chosen', () => {
  const books = sync.read('books', { genre: 'sf' }, { title: true, cost: true, author: { name: true }, reviews: many({ limit: 3, args: { rating: 5 } }, { text: true }), 'reviews~2': many({ limit: 1 }, { rating: true }), editions: { year: true } });
  type Book = Data<typeof books>[number];

  expectTypeOf<Data<typeof books>>().toExtend<readonly unknown[]>();
  expectTypeOf<Book['id']>().toEqualTypeOf<number>();
  expectTypeOf<Book['$key']>().toEqualTypeOf<string>();
  expectTypeOf<Book['revision']>().toEqualTypeOf<number>();
  expectTypeOf<Book['title']>().toEqualTypeOf<string>();
  expectTypeOf<Book['cost']>().toEqualTypeOf<string | undefined>();
  expectTypeOf<NonNullable<Book['author']>['name']>().toEqualTypeOf<string>();
  expectTypeOf<null>().toExtend<Book['author']>();
  expectTypeOf<Book['reviews'][number]['text']>().toEqualTypeOf<string>();
  expectTypeOf<Book['reviews~2'][number]['rating']>().toEqualTypeOf<number>();
  expectTypeOf<Book['editions'][number]['year']>().toEqualTypeOf<number>();
  expectTypeOf<Book>().not.toHaveProperty('summary');
});

it('gives one record or null', () => {
  const book = sync.read('book', { id: 1 }, { title: true });

  expectTypeOf<(typeof book)['state']['data']>().extract<null>().toEqualTypeOf<null>();
  expectTypeOf<Data<typeof book>['title']>().toEqualTypeOf<string>();
});

it('knows a tree', () => {
  const thread = sync.read('comments', {}, { text: true, replies: repeat({ limit: 10, total: 200 }) });
  type Comment = Data<typeof thread>[number];

  expectTypeOf<Comment['replies'][number]['replies'][number]['text']>().toEqualTypeOf<string>();
});

it('takes nothing the server has not', () => {
  // @ts-expect-error there is no such read
  sync.read('boks', {}, { title: true });
  // @ts-expect-error there is no such field
  sync.read('books', {}, { titel: true });
  // @ts-expect-error there is no such field of the author
  sync.read('books', {}, { author: { title: true } });
  // @ts-expect-error nor deeper
  sync.read('books', {}, { reviews: many({ limit: 1 }, { txt: true }) });
  // @ts-expect-error a link is not a value
  sync.read('books', {}, { author: true });
  // @ts-expect-error a value is not a link
  sync.read('books', {}, { title: { a: true } });
  // @ts-expect-error the argument is of another type
  sync.read('books', { genre: 5 }, { title: true });
  // @ts-expect-error the argument must be there
  sync.read('book', {}, { title: true });
  // @ts-expect-error the argument of a link is of another type
  sync.read('books', {}, { reviews: many({ limit: 1, args: { rating: 'a' } }, { text: true }) });
});

it('knows the commands', () => {
  const run = sync.run('countBooks', {});

  expectTypeOf(run.done).toEqualTypeOf<Promise<number>>();
  expectTypeOf(sync.newId('book')).toEqualTypeOf<string>();
  expect(() => sync.run('closeShop'));
  // @ts-expect-error the arguments must be there
  expect(() => sync.run('renameBook'));
  // @ts-expect-error there is no such command
  expect(() => sync.run('burn', {}));
  // @ts-expect-error the argument must be there
  expect(() => sync.run('renameBook', { id: 1 }));
  // @ts-expect-error the argument is of another type
  expect(() => sync.run('renameBook', { id: 1, title: 5 }));
  // @ts-expect-error there is no such type
  expect(() => sync.newId('shop'));
});

it('knows the effects', () => {
  createClient<Shop>({
    schema,
    effects: {
      createBook: (draft, { id, title }) => {
        expectTypeOf(title).toEqualTypeOf<string>();
        draft.create('book', id, { title, author: 1, reviews: [1] });
        draft.update('book', id, ({ cost }) => ({ cost }));
        draft.read('books', ({ genre }) => genre === 'sf').append(id);
        draft.list('book', id, 'reviews', ({ rating }) => rating === 5).append(id);
        // @ts-expect-error there is no such field
        draft.update('book', id, { titel: title });
        // @ts-expect-error there is no such read
        draft.read('boks');
        // @ts-expect-error it is not a list
        draft.list('book', id, 'author');
      },
      // @ts-expect-error there is no such command
      burn: () => undefined,
    },
  });
});

it('gives the type of the data by the read', () => {
  const books = sync.read('books', {}, { title: true });
  const book = sync.read('book', { id: 1 }, { title: true });

  expectTypeOf<DataOf<typeof books>[number]['title']>().toEqualTypeOf<string>();
  expectTypeOf<null>().toExtend<DataOf<typeof book>>();
  expectTypeOf<undefined>().not.toExtend<DataOf<typeof book>>();
  expectTypeOf<DataOf<number>>().toBeNever();
});

it('knows a type without links', () => {
  interface Tasks {
    types: { task: { key: { readonly id: number }; fields: { readonly title: string; readonly isDone: boolean } } };
    reads: { tasks: { returns: 'task'; list: true } };
    commands: { finishTask: { args: { readonly id: number | string } } };
  }

  const tasks = createClient<Tasks>({
    schema,
    effects: {
      finishTask: (draft, { id }) => {
        draft.create('task', id, { title: 'Write', isDone: true });
        draft.update('task', id, ({ isDone }) => ({ isDone: isDone !== true }));
        // @ts-expect-error there is no such field
        draft.update('task', id, { titel: 'Write' });
        // @ts-expect-error it has no lists
        draft.list('task', id, 'title');
      },
    },
  });

  // @ts-expect-error there is no such link
  expect(() => tasks.read('tasks', {}, { author: { name: true } }));
});
