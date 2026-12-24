# sync-js

The client of [sync](https://github.com/EugeneErg/sync): the front chooses the data, and gets only what has changed. For any framework or none; no dependencies.

It speaks [the sync standard](https://eugeneerg.github.io/docs/standards/sync/), so the server may be any one that does.

> **It only reads so far.** Being made: commands with an instant effect and a queue that survives without a connection, storage on the device, more of a nested list. Not on npm yet, and nothing is stable before 1.0.

## Reading

```ts
import { createClient, many, repeat } from '@eugene-erg/sync';
import schema from './sync.schema.json';

const sync = createClient<Shop>({
  schema,                                                  // the server writes it: sync:schema
  url: 'https://api.example/sync',
  headers: () => ({ Authorization: `Bearer ${token}` }),
});

const books = sync.read('books', { genre: 'sf' }, {
  title: true,
  author: { name: true },
  reviews: many({ limit: 3, args: { rating: 5 } }, { text: true }),
}, { limit: 20 });

const stop = books.subscribe(({ data, status, hasMore }) => {
  data?.[0]?.author?.name;
});

books.more();      // the next page
books.refresh();   // ask now whether something has changed
stop();
```

- **Nothing is asked for until somebody subscribes**, and nothing is refreshed after the last one has gone.
- **What is asked for at one moment goes in one request**, and is shown at one moment.
- **A record that has not changed is the same object** as before, so a screen draws again only what has. All of them are frozen.
- **It is refreshed** once a minute while the page is visible, when it becomes visible again, and when the connection is back. `{ follow: false }` turns this off, for a search.

| State | |
|---|---|
| `data` | `undefined` until something has come; `null` when there is no such record |
| `status` | `loading`, `ready`, or `error`: there are no data |
| `stale` | the data are here, but could not be refreshed |
| `error` | why: `code` and `message`, and `violations` of the arguments |
| `hasMore` | whether `more()` would give something |

A lost connection and a failure of the server pass by themselves: the client asks again after 1, 2, 4 … 60 seconds. The data on the screen stay, except when they are not for this user any more.

### The records

- The key and the version come always. `$key` is the key as a text, for the rows of a list.
- **A link to one** is a record or `null`. **A link to many** is an array; `hasMore(book.reviews)` tells whether the server has more of it.
- **A hidden field** is there without a value: `undefined`.
- **One link twice** has a second name: `'reviews~2': many({ limit: 1 }, { rating: true })`.

### A tree

```ts
sync.read('comments', {}, {
  text: true,
  replies: repeat({ limit: 10, total: 200 }),              // the same fields at any depth, up to 200 records
});
```

A chain to the root is the same: `parent: repeat({ total: 20 })`. Where it was cut there is `undefined`, and `null` is its end. In data that go in a circle a record is shown inside of itself once, and without what is under it.

## In React

`subscribe` and `state` are what `useSyncExternalStore` wants:

```ts
const useRead = <T,>(read: Read<T>) => useSyncExternalStore((told) => read.subscribe(told), () => read.state);
```

Make the read outside of the drawing, or in `useMemo`: every `sync.read()` is a new one.

## Types

The types follow from the selection: what was not chosen is not in the result, and what the server has not is an error. What the server has is told by an interface. It is written by hand for now; it will be made from the schema.

```ts
interface Shop {
  types: {
    book: {
      key: { id: number };
      version: { revision: number };
      fields: { title: string; cost: string | undefined };   // undefined: it may be hidden
      one: { author: 'author' };
      many: { reviews: { type: 'review'; args: { rating?: number } } };
    };
    author: { key: { id: number }; fields: { name: string } };
    review: { key: { id: number }; fields: { text: string; rating: number } };
  };
  reads: {
    books: { returns: 'book'; list: true; args: { genre?: string } };
  };
}
```

A mistake in a selection is told when `read()` is called too, by the schema: `WrongRead`.

## The tests

The answers in `tests/protocol` are [the stories](https://github.com/EugeneErg/sync/tree/main/protocol) every implementation must pass. After each step the client must have exactly what the server would give it anew; `whole.json` is that, as the PHP server has told it.

## License

MIT
