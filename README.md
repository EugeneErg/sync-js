# sync-js

The client of [sync](https://github.com/EugeneErg/sync): the front chooses the data, gets only what has changed, and loses no action made without a connection. For any framework or none; no dependencies.

```sh
npm install https://github.com/EugeneErg/sync-js/releases/download/v1.0.0/sync.tgz
```

It is not on npm yet, so this is the address of a release. The package has its name, `@eugene-erg/sync`, all the same. For the next version give its address.

It speaks [the sync standard](https://eugeneerg.github.io/docs/standards/sync/), so the server may be any one that does.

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
books.more(book.reviews);   // the next page of a list inside of a record
books.refresh();   // ask now whether something has changed
stop();
```

- **Nothing is asked for until somebody subscribes**, and nothing is refreshed after the last one has gone.
- **What is asked for at one moment goes in one request**, and is shown at one moment.
- **A record that has not changed is the same object** as before, so a screen draws again only what has. All of them are frozen.
- **It is refreshed** by [signals](#signals), if there are any, and without them once a minute while the page is visible, when it becomes visible again, and when the connection is back. `{ follow: false }` turns this off, for a search.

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
- **A link to one** is a record or `null`. **A link to many** is an array; `hasMore(book.reviews)` tells whether the server has more of it, and `books.more(book.reviews)` takes the next page.
- **A hidden field** is there without a value: `undefined`.
- **One link twice** has a second name: `'reviews~2': many({ limit: 1 }, { rating: true })`.

### A list inside of a record

```ts
if (hasMore(book.reviews)) {
  button.onclick = () => books.more(book.reviews);         // the read it was taken from, and the list as it is there
}
```

The list grows in its place, in the same record of the same read. From then on it has pages of its own: what is added or removed anywhere in it comes with the next refresh, without gaps and repetitions. Effects reach all of it. When the record leaves the screen, its list is asked for no more; after the page is opened again, the list begins with its first page.

### A tree

```ts
sync.read('comments', {}, {
  text: true,
  replies: repeat({ limit: 10, total: 200 }),              // the same fields at any depth, up to 200 records
});
```

`comments.more(comment.replies)` opens the replies that were cut, at any depth.

A chain to the root is the same: `parent: repeat({ total: 20 })`. Where it was cut there is `undefined`, and `null` is its end. In data that go in a circle a record is shown inside of itself once, and without what is under it.

## Commands

```ts
const sync = createClient<Shop>({
  schema,
  effects: {                                               // what the screen shows before the server has answered
    createBook: (draft, { id, title }) => {
      draft.create('book', id, { title });
      draft.read('books', ({ genre }) => genre === undefined).append(id);
    },
    renameBook: (draft, { id, title }) => draft.update('book', id, { title }),
  },
});

const id = sync.newId('book');
const { done } = sync.run('createBook', { id, title: 'Dune' });
sync.run('renameBook', { id, title: 'Dune Messiah' });     // the server has not made it yet, and need not have
```

- **Commands given at one moment go in one request.** What the user sees at once is what the effects say; when the server has answered, its data take the place of that, at one moment and without a blink.
- **A command is done once**, however many times it was sent. When an answer was lost, the client first asks what has become of the command.
- **A new record has a temporary id**, and it may be used everywhere at once, even after the server has given the real one. `$key` stays the same, so the row of a list is not made anew. Where the project lets the client make the keys, `newId()` gives a real one.
- **A command waits only for those over the same records.** One that has failed does not hold back the others.
- **If somebody else has changed the record** since the user saw it, the server refuses with `conflict`. The versions are sent by themselves.
- **What breaks the rules of the schema is refused at once**, without a request: `invalid_args`.
- `$pending` of a record tells whether it holds something the server has not confirmed.

`saved` tells that the command is on the device: if the page is closed now, it will be done. `done` gives the result, or throws `Rejected` with `code`, `message` and `violations`. It need not be waited for: everything is in the queue too.

### Effects

An effect is laid over the data of every read, each time anew, so when the command is refused there is nothing to undo. It is not needed: without one the screen changes when the server has answered.

| | |
|---|---|
| `create(type, id, fields)` | a new record. A link is given by its key. A field not given is `null` or an empty list, if it may be |
| `update(type, id, fields)` | the fields, or a function of what they were |
| `remove(type, id)` | the record goes from everywhere |
| `read(name, matches?)` | the list of a read: `prepend(id)`, `append(id)`, `remove(id)` |
| `list(type, id, field, matches?)` | the same for a link to many |

`matches` chooses by the arguments. A list with arguments must be chosen: only the project knows whether a new book is of that genre. What is appended to a list of which not all is here is not shown; it will come with its page.

### Files

```ts
const photo = sync.file(input.files[0]);                   // a name, at once
sync.run('addPhoto', { ad, photo });
```

- **The command waits for its files**, and holds nobody but those over the same records.
- **A file goes by pieces**, and after a break goes on from where it was. With a storage that stays it goes on after the page was closed, too.
- **How much is there** tells `upload: { sent, size }` of a waiting command, in bytes.
- **To show it before the server does**, take `URL.createObjectURL(file)`; after the page was opened anew, `await sync.blob(photo)` gives the file while its command is not done.
- **What the server does not take** refuses the command: `file_too_large`, `file_refused`, or a reason of the project. The file stays until `dismiss()`, so the same command may be given again.
- **A file chosen and not used** is removed in a day.

They go by [tus](https://tus.io/protocols/resumable-upload) to `files` beside the `url`: `/files` for `/sync`. Another address is the option `files`. A piece is up to 900 KB, because nginx takes no more than 1 MB until it is told to; when something on the way takes less, the pieces get smaller by themselves.

### The queue

```ts
sync.queue.subscribe(({ waiting, rejected, stopped }) => { /* … */ });
```

| | |
|---|---|
| `waiting` | the commands not done yet: `id`, `name`, `args`, `isSent`, `attempts`, `error` of the last attempt, `upload` of its files |
| `rejected` | the refused ones with the `reason`, until `dismiss(id)` |
| `stopped` | why nothing is sent at all: the user has to sign in, or the client is too old. `resume()` goes on |
| `cancel(id)` | takes back a command that was never sent, and those that need the record it creates. Gives `false` when it is too late |

## Signals

The server tells that something has changed, and the client reads it again at once.

```ts
import { Centrifuge } from 'centrifuge';                   // npm install centrifuge
import { centrifugo } from '@eugene-erg/sync/centrifugo';

const sync = createClient<Shop>({
  schema,
  channel: centrifugo(() => new Centrifuge('wss://shop.example/connection/websocket')),
});
```

- **A signal has no data**, only "read again". So one that is lost, or one too many, breaks nothing, and the rights are checked by reading, as always.
- **It listens to what is on the screen**, and to nothing else. When nobody looks, the connection is closed after half a minute.
- **What came while an answer was on the way** is read once more. Many signals together are one reading.
- **It still asks by time**, every five minutes, and every minute while there is no connection.

**Another way to deliver them** is an object with the interface `Channel`: it opens a connection, is told which topics to listen to, and says `changed(topics)`, `connected()` and `disconnected()`. The client does not know what is behind it: Mercure, a push of a telephone, a test.

**Centrifugo** needs a namespace that lets everybody listen: the name of a topic is a hash with a secret, so whoever does not read the data does not know it either.

```json
{
  "client": { "allow_anonymous_connect_without_token": true, "allowed_origins": ["https://shop.example"], "channel_limit": 1000 },
  "channel": { "namespaces": [{
    "name": "sync", "allow_subscribe_for_client": true, "allow_subscribe_for_anonymous": true,
    "history_size": 10, "history_ttl": "300s", "force_recovery": true
  }] }
}
```

With the history nothing is read again after a short break, if nothing has changed. A page may have more topics than `channel_limit` lets, 128 by itself: the rest are read by time, and the console tells of it.

## On the device

```ts
import { createClient, indexedDb } from '@eugene-erg/sync';

const sync = createClient<Shop>({ schema, storage: indexedDb({ account: user.id }) });
```

- **What was read is shown at once** the next time, and without a connection too; then it is refreshed by the difference.
- **What was not sent is sent the next time**, and its effect is on the screen from the start.
- **All the windows have one queue.** A command given in one is seen in the others, and one window sends at a time.
- **Everyone has a storage of his own**, by `account`. When another user signs in, close this client and make a new one.

Without `storage` the same is kept until the page is closed: a list the user comes back to is here at once.

| `await sync.close(…)` | |
|---|---|
| `()` | everything stays for the next time. Without a storage that stays, throws `PendingCommands` while something waits |
| `{ data: 'forget' }` | the user signs out: nothing of his is left on the device. Throws `PendingCommands` too |
| `{ pending: 'discard' }` | the commands not done may be lost |

- **What nobody has looked at for 30 days is forgotten**, and all but the last 200 reads. A new schema of the types or reads begins them anew; the commands stay.
- **A command sent longer ago than the server remembers** (`retentionDays`) and never answered is not sent again, or it might be done twice. It is refused with `unknown`, and the user decides.
- **When the device cannot keep a command**, the reads give their place. If that is not enough, it is refused with `not_saved`. When there is no storage at all, the client works as without one and says so in the console.
- A browser may clear a storage by itself when the disk is full; `navigator.storage.persist()` asks it not to.

Another place, such as SQLite of a telephone, is an object with the interface `Storage`: a few tables, a transaction, a word to the others. Make a table by the name that is asked for: a later version may have one more. In the table `files` the values hold a `Blob`.

## In React

`subscribe` and `state` are what `useSyncExternalStore` wants:

```ts
const useRead = <T,>(read: Read<T>) => useSyncExternalStore((told) => read.subscribe(told), () => read.state);
```

Make the read outside of the drawing, or in `useMemo`: every `sync.read()` is a new one.

## Types

The types follow from the selection: what was not chosen is not in the result, and what the server has not is an error. What the server has is written from its schema:

```sh
npx @eugene-erg/sync sync.schema.json src/shop.ts --name Shop
```

```ts
/** What the server has. */
export interface Shop {
  types: {
    book: {
      key: { readonly id: number };
      version: { readonly revision: number };
      fields: {
        /** What it costs the shop itself. */
        readonly cost: string | undefined;                 // some users do not see it
        readonly title: string;
      };
      one: { author: 'author' };
    };
    // …
  };
  reads: { /* … */ };
  commands: {
    /**
     * Gives the book another name.
     * May be refused:
     * - `title_taken`: There is such a title already.
     */
    renameBook: {
      args: { readonly id: number | string; readonly title: string };    // a string: the id may be temporary
    };
  };
}
```

- Call it by the full name: `npx sync-types` without this package installed would run a stranger's package.
- The words come from the server: the first paragraph of its comments. An editor shows them where a field is chosen or a command is given.
- What is `deprecated` there is crossed out here.
- Keep the file in the repository. `npx @eugene-erg/sync … --check` in CI fails when it is behind the schema.

`DataOf<typeof books>` is the type of the data of a read, for the parameters of a component.

A mistake in a selection is told when `read()` is called too, by the schema: `WrongRead`.

## What is promised

Only a major version changes this:

- **What the package exports**, with the names of the options and of the fields. New ones may come, and those of the options are never required. `createClient` makes a client; the class is not for extending.
- **What you implement**: `Storage`, `Channel` and `Surroundings` get no new methods. `Storage` may be asked for a new table.
- **The codes** of errors and refusals: `at_work`, `unknown`, `not_saved` and the others. New ones may come, so have words for one you do not know.
- **What lies on a device**: a later version sends the commands that an earlier one has kept. What was read may be read anew.
- **The file that `sync-types` writes** goes with every version of the same major one.

The messages of the errors and of the console may change.

## The tests

The answers in `tests/protocol` are [the stories](https://github.com/EugeneErg/sync/tree/main/protocol) every implementation must pass. After each step the client must have exactly what the server would give it anew; `whole.json` is that, as the PHP server has told it. Those in `tests/protocol/client` are what only a newer server would say: a client stays on a device for long, so it must not lose an action of a user over a word it does not know.

## License

MIT
