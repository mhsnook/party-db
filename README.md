# PartyDB — Tanstack DB meets PartyKit

> incubating. Cookbooks: [`docs/cookbooks`](./docs/cookbooks/) · Design:
> [`architecture.md`](./docs/architecture.md) · open questions:
> [`unspecified.md`](./docs/unspecified.md) · open work:
> [issues](https://github.com/mhsnook/party-db/issues).

**PartyDB connects your TanStack DB collections to your Database with
optimistic updates and realtime sync — and near-zero config — over a
Cloudflare Durable Object via PartyKit.** Your tables, constraints, and auth
work unchanged; no migration, no second copy of the truth.

If you're already familiar with Tanstack DB, you don't need to learn
anything else; PartyDB handles everything after your `todos.insert()`
and up until your `useLiveQuery(todos)` receives the updated data.

**Our Goals / Offerings for the Developer**

- **Near-zero config** — You bring your database, set up one little PartyServer
  and pass it your schemas — this is all the config you need.
- **Tanstack Performance** — Tanstack DB's live queries already provide best-
  in-class performance and fine-grained reactivity; data flows seamlessly from
  the server to your components.
- **Optimistic writes** — Collection updates like `todos.insert` (and `update`
  / `delete`) land instantly on your client, then settle on the server's
  confirmation, (or roll back if it's rejected); you don't have to configure
  the Tanstack Collection's `onUpdate` functions, they just work.
- **Typed end to end** — Collections take their types from your Zod schema, so
  reads and writes are fully type-safe.
- **Composable and bail-out-able** — You don't have to limit your app to just
  single CRUD operations; you can compose them with the Collection's
  transactions pattern, and those transactions are applied faithfully as an
  atomic commit on the database before confirmation; you can call RPCs on the
  server too, and as long as you yield back the changed rows, it *just works*.
- **Seamless snapshot + backfill** — When a client connects, it loads a snapshot
  of the published tables, notices the age of this snapshot (maybe each table
  has different cache settings), and then loads up all the change operations
  since that time and replays them, for optimal load-and-catchup performance,
  and, as always, zero config.


**Write → Confirm → Settle:** You (the developer, building a cool
app with modern/realtime UX) will write `coll.insert()` in one place, and read
`const { data } = useLiveQuery(...)` in another place — another component or
another machine entirely!

**As of today** we support the first two modes plus the Postgres write path:
transparent, RDBMS, and Postgres CRUD.

 - Milestone 0: **Transparent mode:** clients hold collection schemas but the server passes write
   messages through transparently; no auth
 - Milestone 1: **RDBMS mode:** server and client share collection schemas and the server keeps
   the authoritative and historical copy of the database in SQLite — embedded in the
   Durable Object **or** in D1. Includes
	auth, global seq, transactions, snapshot+backfill.
 - Milestone 2a: **Postgres write path (shipped):** the same RDBMS mode, now against a
   real Postgres — CRUD + `RETURNING`, the `_oplog` beside your data, `?since` deltas,
   SQLSTATE constraint errors, identical wire contract. What's *not* yet live: writes
   that bypass `/write` (cron, other services, trigger side-effects) — those need the WAL.
 - Milestone 2a′: **Postgres-native RLS on writes (shipped):** an `auth` hook injects the
   caller's verified JWT claims into the write transaction (`SET LOCAL`), so your *own*
   Row-Level Security policies enforce per-user/per-tenant writes — a forged write comes
   back `403`. See [cookbook 08](./docs/cookbooks/08-postgres-rls.md).

**Future**

- Milestone 2b: **Postgres, all DB ops:** everything above, plus the global WAL as the
  stream (out-of-band writes fan out live), RPCs, RLS-enabled *reads* (identity-aware
  snapshot / backlog / fan-out), table-sharing config, user-protected tables.
- Milestone 3: **Not just a party anymore:** query slicing, RLS-in-JS -- most apps
  don't work as parties, you need to filter content by more than just public-or-userID.
  Two pieces have landed: per-collection access policies with owner rows
  ([cookbook 05](./docs/cookbooks/05-public-and-private-collections.md)), on every adapter,
  and loading a collection by slice of one immutable column (`sliceBy`).
- Far Future: **Codegen mode:** build the entire system from a DB string or schemas, live
  codegen, send schema changes over the wire, etc.


**Examples:** (the homepage, with a simulated demo, lives in [`site/`](./apps/site/README.md))

- [React + RDBMS](./apps/example-react-rdbms/README.md) (structured SQLite/D1 + auth, from Milestone 1)
- [React · Polyglot](./apps/example-react-polyglot/README.md) (🚧 public catalog + per-user
collections — the API-first scaffold for [cookbook 05](./docs/cookbooks/05-public-and-private-collections.md))
- [React](./apps/example-react/README.md) (`App.tsx` + `server.ts`,
`useLiveQuery`, zero-config writes, Milestone 0)
 - [vanilla JS](./apps/example/README.md)

(Yes, it really is that simple; we're not messing around about "near-zero config".)

## Client

```ts
import { createPartyDb, partyTransport, definePartyCollection } from 'party-db/client'
import { z } from 'zod'
import { todoSchema, listSchema } from './my-schemas'

// ✅ This is the entire PartyDB setup right here
const transport = partyTransport({ host: 'my-app.partykit.dev', room: 'team-42' })
const { db, isConnecting } = createPartyDb(transport, [
  definePartyCollection({ name: 'todos', key: 'id', schema: todoSchema }),
  definePartyCollection({ name: 'lists', key: 'id', schema: listSchema }),
])

// db.todos is a normal TanStack DB collection.
db.todos.insert({ id: crypto.randomUUID(), text: 'ship it', done: false, list_id })
// -> optimistic locally -> POST /write -> ack(seq) -> arrives on socket -> settled.
// every other client in 'team-42' sees it land too.
```

That's the surface: a transport + some collection configs.

## Server (Cloudflare Worker + PartyServer)

```ts
import { PartyDbServer } from 'party-db/server'
import { routePartykitRequest } from 'partyserver'
// ✅ Same schemas you use on the client
import { todoSchema, listSchema } from './my-schemas'

// one room class serves BOTH the WebSocket and POST /write
// broadcasts these tables to everyone in the shared room
export class Main extends PartyDbServer {
  collections = [
    { name: 'todos', key: 'id', schema: todoSchema },
    { name: 'lists', key: 'id', schema: listSchema },
  ]
  // your tables, your DDL — party-db only CRUDs over them:
  onStart() {
    this.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS todos (...)`) // and lists
    return super.onStart()
  }
}

export default {
  fetch(req: Request, env: Env) {
    return routePartykitRequest(req, env) ?? new Response('not found', { status: 404 })
  },
}
```

```jsonc
// wrangler.jsonc — the DO + SQLite binding
{
  "durable_objects": { "bindings": [{ "name": "Main", "class_name": "Main" }] },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["Main"] }],
}
```

Host it, point clients at `host`/`room`, and the DOs spin up on demand — each one
serving its room's socket and `/write`, persisting to its own SQLite.

## Cross-collection atomic writes

`db.todos` are first-class TanStack DB collections, so cross-collection atomic
writes use TanStack's own `createTransaction` with this `persist` function as the
mutationFn. It sends your whole transaction as one `/write` POST that the server
commits **all-or-nothing**, and `isPersisted` resolves only once every assigned
`seq` has settled — so the *write* is atomic from client to server, and then then
subscribers receive the constituent writes **in order** (by `seq`) and apply them
as they arrive.

```ts
import { createTransaction } from '@tanstack/db'

const { db, persist } = createPartyDb(transport, [posts, postTags])

const tx = createTransaction({ mutationFn: persist })
tx.mutate(() => {
  db.posts.insert({ id: pid, title: 'hi' })
  db.post_tags.insert({ id: crypto.randomUUID(), postId: pid, tag: 'intro' })
})
await tx.isPersisted.promise // both land in one POST, or neither does
```

## Loading one thread at a time

A comments table holds every thread, but a page shows one. Name the column the
collection is sliced by, and a client loads only the threads its live queries ask
for. A new comment reaches only the clients watching that thread.

```ts
const comments = definePartyCollection({
  name: 'comments',
  key: 'id',
  schema: commentSchema,
  sliceBy: 'thread_id',
})

// the live query's `where` is the subscription
const { data } = useLiveQuery(
  (q) => q.from({ c: db.comments }).where(({ c }) => eq(c.thread_id, threadId)),
  [threadId],
)
```

When the last query for a thread goes away, the client unsubscribes and remembers
where it stopped. Opening that thread again loads only the comments written since.
A `where` that doesn't constrain `thread_id` loads the whole table. The slice column
can't change on a row: an update that carries it is refused with a 400. Your access
policies still decide which rows each user sees. See
[architecture §18](./docs/architecture.md).

## Rows your server writes itself

Not every row comes from a client. When the code writing it is your own — a job,
an agent, a webhook handler running inside the room's Durable Object — call
`this.commit()` instead of your own `INSERT`, and the row syncs like any other
write: a `seq`, an `_oplog` entry, and fan-out to every socket in the room.

```ts
export class Article extends PartyDbServer {
  collections = [{ name: 'notes', key: 'id', schema: noteSchema }]

  async review(articleId: string) {
    for await (const note of runTheModel(articleId)) {
      // returns the resolved rows + their seq; throws if the database rejects
      await this.commit([{ channel: 'notes', ops: [{ type: 'insert', value: note }] }])
    }
  }
}
```

Every client watching the room sees each note appear as it commits — no new
endpoint, no polling. Writing the same row with raw SQL instead would reach a
freshly-connecting client (through the snapshot) and *never* an already-connected
one, because only the oplog feeds the stream. See
[cookbook 9](./docs/cookbooks/09-server-originated-writes.md).

## A Server that can't subclass holds the core instead

`PartyDbServer` is a thin subclass over `PartyDbCore`. If your Durable Object
already extends another partyserver `Server` — an agents-SDK `AIChatAgent`, say —
you can't subclass `PartyDbServer` too. Hold the core instead: construct it in
`onStart`, call `init()`, and forward `onConnect` / `onMessage` / `onRequest` to it.

The party-db client marks every connect and write POST with `?proto=party-db`,
and the server exports `isPartyDbRequest`, so your server can route party-db
traffic beside its own without any configuration:

```ts
import { PartyDbCore, SqliteAdapter, isPartyDbRequest } from 'party-db/server'

export class ArticleAgent extends AIChatAgent<Env> {
  db!: PartyDbCore

  async onStart() {
    this.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS notes (...)`) // your tables, as ever
    const engine = {
      exec: (q, ...b) => this.ctx.storage.sql.exec(q, ...b),
      transaction: (fn) => this.ctx.storage.transactionSync(fn),
    }
    this.db = new PartyDbCore({
      collections,
      adapter: new SqliteAdapter(engine, collections),
      // you own the sockets: fan out only to the connections tagged party-db
      broadcast: (msg) => {
        for (const conn of this.getConnections('party-db')) conn.send(msg)
      },
    })
    await this.db.init()
  }

  // tag party-db connects so the broadcast above finds them after hibernation
  getConnectionTags(conn, ctx) {
    return isPartyDbRequest(ctx.request) ? ['party-db'] : []
  }

  // Using access policies with an 'owner', 'authed' or role read? `broadcast` is
  // handed the audience for each frame — 'all', 'authed', { uid } or { role } — so
  // send to `this.getConnections(audienceTag(audience))` for anything but 'all'. The core
  // also needs each socket's user: pin
  // `viewerTags(await this.db.resolveViewer(ctx.request))` in getConnectionTags and
  // pass `viewerFromTags(conn.tags)` to connect/handleMessage. PartyDbServer does
  // exactly this. Call `assertConnectionId(conn.id)` first in getConnectionTags:
  // a client picks its own connection id, and partyserver stores it as a tag.
  // A read grant that names an owner and a role, or several roles,
  // also needs `connectionsOf: (audience) => <the wrappers below, for
  // this.getConnections(audienceTag(audience))>`: one user can be in two of those
  // audiences, so the core sends each socket its own frame.

  // Using `sliceBy`? This host works as written, but every client is sent every
  // slice. To route each write to that slice's watchers, wrap each party-db socket
  // as a `PartyDbConnection` (id, send, viewer, and a hibernation-safe slot for its
  // subscriptions), pass the core `connections: () => <those wrappers>`, hand the
  // same wrappers to connect/handleMessage, and call `this.db.disconnect(conn.id)`
  // from onClose. PartyDbServer does exactly this (architecture §18).

  onConnect(conn, ctx) {
    if (isPartyDbRequest(ctx.request)) return this.db.connect((m) => conn.send(m), ctx.request.url)
    // ...your own socket traffic
  }

  // party-db's up-frames (subscribe / unsubscribe). The core drops any frame that
  // isn't its own, so forward every message — then hand it to your own protocol as
  // before. Don't replace your handler with this one.
  onMessage(conn, message) {
    this.db.handleMessage((m) => conn.send(m), message)
    return super.onMessage(conn, message) // ...your own socket traffic
  }

  onRequest(req) {
    if (isPartyDbRequest(req)) return this.db.handleWrite(req)
    // ...your own routes
  }
}
```

The core sends the same wire frames a `PartyDbServer` room sends, on the
connections you route to it — nothing is namespaced onto a shared socket
([architecture §15](./docs/architecture.md)). `commit()` works the same way
here: `this.db.commit(batches)`. The tested copy of this pattern is `Composed`
in `test/integration/worker.ts`.

## What an update writes

`todos.update(id, (d) => void (d.done = true))` sends `done` and the key — nothing
else. TanStack already tracks which fields your mutation touched, and the server SETs
exactly the columns it receives, so a column you never touched is never written back
from your (possibly stale) copy of the row. Two clients editing *different* columns of
one row both keep their edit. Two clients editing the *same* column still resolve
last-write-wins.

An update whose key matches **no row** — deleted underneath you, never there, or
invisible to your Postgres RLS policy — is rejected, not silently dropped:

```ts
try {
  await todos.update('t1', (d) => void (d.status = 'accepted')).isPersisted.promise
} catch (e) {
  if (e instanceof WriteError && e.code === 'missing-row') {
    // the row is gone; the optimistic change has already rolled back
  }
}
```

The POST rolls back whole (409), so nothing is committed and no subscriber sees an op
for a row that does not exist.

A **delete** of a row that is already gone still succeeds — that is the state you asked
for. Your optimistic removal settles instead of rolling back, and the delete that fans
out is a no-op for every client that no longer holds the row. Nothing flickers back
onto the screen.

## Options

Per collection, on `definePartyCollection`:

| Option | Default | What it does |
| --- | --- | --- |
| `name` | — | the channel, which is also your table name |
| `key` | — | the primary key column |
| `schema` | none | a Zod or StandardSchema. With a Zod object, only the columns it lists are sent to clients. Omitted, or a schema party-db can't read columns from, the room stores the collection as opaque blobs (embedded only) |
| `ownerColumn` | none | the column that must equal the writer's uid for an `'owner'` policy; set alone, it makes the collection fully private |
| `access` | `'public'` | who may read, insert, update and delete: one policy or grant, or one per verb (`docs/architecture.md` §17 and [Roles](#roles)) |
| `serverOnly` | none | columns the server stores and never sends. Your own `commit()` can write them; a client insert or update that names one is rejected 400. Each must be optional in `schema`, with no default ([cookbook 9](docs/cookbooks/09-server-originated-writes.md#a-column-only-the-server-sees)) |
| `snapshot` | `true` | `false` sends a connecting client no rows for this collection; it tails from there, and a reconnect still fills the gap. If the gap is older than `oplogRetention`, the collection empties and tails again |

Per room, as class fields on your `PartyDbServer` subclass:

| Option | Default | What it does |
| --- | --- | --- |
| `collections` | `[]` | the collections this room serves |
| `oplogRetention` | `10_000` | `_oplog` rows kept per room; a client whose cursor is older gets a fresh snapshot. `0` keeps everything. If you restore a backup, [give the room a new epoch](docs/architecture.md#8b-a-log-that-starts-over-gets-a-new-epoch) |
| `maxWriteBytes` | 1 MiB | a larger `POST /write` body is rejected 413. `0` disables the check |
| `maxWriteOps` | `1_000` | a POST with more ops across all batches is rejected 413. `0` disables the check |
| `auth` | none | resolves the writer's verified identity from the request; set, an anonymous write is rejected 401 |
| `anonRole` | none | the Postgres role an anonymous write runs as, when `auth` is set. Postgres only |
| `createAdapter()` | embedded SQLite | override to persist into D1 or Postgres |

Per transport, on `partyTransport`:

| Option | Default | What it does |
| --- | --- | --- |
| `host` | — | where the Worker runs |
| `room` | — | the room to join |
| `party` | `'main'` | which Durable Object binding serves the room |
| `token` | none | the credential for a gated room; a function is read again on every connect and write |
| `keepalive` | `true` | a write already sent survives the page unloading ([Leaving the page](#leaving-the-page)). `false` sends every write without it |

Per client, the third argument of `createPartyDb`:

| Option | Default | What it does |
| --- | --- | --- |
| `settleTimeoutMs` | `30_000` | a write whose seq has not streamed back by then rejects. `Infinity` waits forever |
| `compareCursor` | numeric | how two cursors order, for an authority whose seq is not a number |

## Roles

A verb's policy can be a grant: `{ owner: true, roles: ['editor'] }` is met by the
row's owner or by anyone holding the `editor` role. Either field can stand alone.
The roles come from your `auth` hook's verified claims, as `claims.roles`, a list
of strings. They count only beside a `sub`.

```ts
const reviews = definePartyCollection({
  name: 'reviews',
  key: 'id',
  schema: reviewSchema,
  ownerColumn: 'reviewed_by',
  access: {
    read: 'public',
    insert: 'owner',
    update: { owner: true, roles: ['editor'] },
    delete: { owner: true, roles: ['editor'] },
  },
})

// every verb, editors only
const drafts = definePartyCollection({ name: 'drafts', key: 'id', schema: draftSchema, access: { roles: ['editor'] } })
```

An owner check is made against the stored row, never the payload, unless the
writer holds one of the roles. A role holder may write a row for any owner.

A socket's identity is fixed when it connects. When a user's roles change, or the
user is deactivated, call `this.reconnectUser(uid)` from your `PartyDbServer`. It
closes that user's sockets with `CLOSE_IDENTITY_CHANGED` (4001), and the client
resets: every collection whose reads depend on the user is replaced by a fresh one
that loads under the new identity (see [Resetting for a new identity](#resetting-for-a-new-identity)). A
composed host does the same with
`getConnections(audienceTag({ uid }))` and `conn.close(CLOSE_IDENTITY_CHANGED)`. In a room whose reads are all
public, sockets are not tagged by user, and this closes nothing.

Until a socket reconnects, a write its user makes under a new role commits, but the
row does not stream back to that socket, so the client's write times out.

Roles are pinned to the socket as partyserver tags. A socket holds 9 tags, so it pins
at most 7 roles, and only the roles some collection's read names. A room whose read
rules name more than 7 roles refuses to start. Roles that only gate writes are not
pinned and do not count. A role grant is not
`WriteIdentity.role`, which is the Postgres role a write runs as.

## onAuthError callback

If a client connection makes it past the initial worker check (stateless auth check)
into the durable object room, and _then_ gets rejected, the socket closes with a
**1008** (policy violation). This is the one kind of disconnect that the PartySocket
client _should not_ try to reconnect from. Client code may wish to notice this kind
of close event and do something with it, such as showing a login challenge.

Every other close code (1006 network, 1011 server, normal) keeps the default reconnect.

```ts
const { db, onAuthError } = createPartyDb(transport, [todos])
onAuthError((err) => {
  // err instanceof AuthError, err.code === 1008 — the socket is down for good.
  redirectToLogin()
})
```

The write (up) path already surfaces its own verdict: `transport.send` throws a
`WriteError` carrying the `401` on a rejected POST.

## Resetting for a new identity

A delta can't take back rows the old identity could read, so when the identity
changes, the client starts over. `reset()` replaces each collection in `db` whose
reads depend on the user with a fresh one. Each fresh collection is `loading` until
its snapshot arrives under the new identity, and the old ones are emptied.

A collection with a `'public'` read is the same for everyone, so a reset keeps it.
Its rows stay on screen, and the redial fetches what it missed.

A reset happens two ways:

- **The room asks for it.** `reconnectUser` closes the socket with a 4001, and the
  client resets on that close, before it redials. A redial the room refuses, such as
  for a deactivated user, leaves nothing behind.
- **The app asks for it.** The room can't see the app sign in someone else, so call
  `reset()`. It redials with the token the transport reads next, so pass `token` as
  a function.

Either way, `onReset` tells you to rebuild your queries on the collections now in
`db`. Read them through `db` each time: `const { todos } = db` keeps the old one.

```tsx
const party = createPartyDb(partyTransport({ host, room, token: () => session.token }), [todos])

async function switchUser(next: User) {
  await signIn(next)
  party.reset()
}

function Root() {
  const [generation, setGeneration] = useState(0)
  useEffect(() => party.onReset(() => setGeneration((g) => g + 1)), [])
  return <App key={generation} db={party.db} /> // remounts every query on the fresh collections
}
```

A query nobody rebuilt shows its old collection empty, and TanStack logs that its
source was cleaned up. A write still waiting to settle across a reset rejects with
`DroppedError`, and its optimistic change rolls back. The write may still have
committed on the server, under the identity it was sent with. That holds for a write
to a public collection too.

Do not call `reset()` from an `onReset` listener: it throws. If a listener throws,
the others still run and the client still redials, then `reset()` rethrows.

To sign out of a room with public reads, clear the token and call `reset()`: the
client loads again as anonymous. `example-react-polyglot` signs in and out this
way, with no page reload. Otherwise, call `close()` and stop rendering `db`. A
deactivated user's client keeps redialing with backoff; once your own auth state
says the user is gone, call `close()`.

## Leaving the page

A write you have made outlives the page. `partyTransport` POSTs it with
[`keepalive`](https://developer.mozilla.org/en-US/docs/Web/API/RequestInit#keepalive),
so closing the tab or following a link to another page does not cancel it. There is
nothing to configure. A route change inside a single-page app never cancels a request.

Browsers limit keepalive requests, and refuse one over the limit: 64 KiB of bodies in
flight per page, `sendBeacon` included, and in Chromium 256 requests. So
`partyTransport` uses `keepalive` for at most 16 KiB and 32 writes at a time, and sends
the rest without it. Those still go out, but an unload can cancel them. Firefox supports
`keepalive` from version 133.

Other scripts share that limit. If an error reporter or a session recorder has more than
48 KiB of its own keepalive requests in flight, the browser can refuse a write, which
fails with a `TransportError`. If that happens in your app, set `keepalive: false`.

`createPartyDb` also returns what an app needs to wait for its writes:

| Function | What it does |
| --- | --- |
| `pendingWrites()` | how many writes the server has not answered yet |
| `onPendingWrites(listener)` | calls `listener(count)` on every change; returns an unsubscribe |
| `whenIdle()` | a promise that resolves once every write sent so far is answered or has failed |
| `guardUnload()` | makes the browser ask before the page closes while a write is pending; returns a function that stops it |

A write is pending until the server commits it or refuses it. The row may stream back a
moment later: for that, await the transaction's `isPersisted.promise`. `whenIdle()` never
rejects, so read a failure from `isPersisted` too.

```tsx
const party = createPartyDb(transport, [todos])

// hold a full page load until the server has every write
async function checkOut() {
  await party.whenIdle()
  location.href = '/checkout'
}

// a "Saving…" indicator
function Saving() {
  const count = useSyncExternalStore(party.onPendingWrites, party.pendingWrites)
  return count > 0 ? <span>Saving…</span> : null
}

// ask before the tab closes on a pending write
party.guardUnload()
```

party-db counts a write from the moment the collection sends it. If your app waits
before it calls `insert()`, or holds an open transaction, party-db can't see that write:
make it before you leave the page. `beforeunload` does not fire reliably on phones, and
browsers show the question only to someone who has interacted with the page.

## Closing a client

`createPartyDb(...)` returns a `close()`. It detaches the down-stream, fails
anything still awaiting a seq, and closes the socket — including the reconnect,
so the client is spent. Any write after it rejects with a `ClosedError`.

One room for the whole app never needs this: the socket lives as long as the tab.
An app with **one room per document** does. It builds a client per room the user
opens, and without `close()` every one of them keeps a live, reconnecting socket
for the life of the tab.

```ts
function openArticle(id: string) {
  const transport = partyTransport({ host: HOST, room: `article-${id}` })
  return createPartyDb(transport, [paragraphs])
}

const article = openArticle('a1')
// ...later, when the user leaves it:
article.close()
```

Closing is one-way. To reopen the room, build a new client — it connects with no
cursor, so the server replays a full snapshot rather than a delta. That is what
you trade for the socket.

## Testing

| Command | Runs |
| --- | --- |
| `pnpm test` | fast node unit suite — no external services |
| `pnpm test:integration` | the real DO/WebSocket path inside workerd (miniflare) |
| `pnpm test:pg` | Postgres driver checks (node + workerd lanes) — needs a Postgres |
| `APP=<dir> pnpm test:e2e` | one app in `apps/`, built, served and driven in Chromium by its own `e2e/` tests |

The `pnpm test:pg` lane (and the `pg-connect` integration test) talk to a **real
Postgres** over `PG_URL`. Without it they **skip**, so a plain `pnpm test` /
`pnpm test:integration` never fails for want of Docker. To run them locally, start
the same pinned Postgres CI uses and point `PG_URL` at it:

```sh
docker run --rm -d --name party-db-pg \
  -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=party_db_test \
  -p 5432:5432 postgres:17-alpine -c wal_level=logical

export PG_URL=postgres://postgres:postgres@localhost:5432/party_db_test
pnpm test:pg && pnpm test:integration
```

`wal_level=logical` is set from day one — it costs nothing and the v2 WAL story
([`postgres-todo.md`](./docs/postgres-todo.md)) needs it.

Each app in `apps/` has its own browser tests in `apps/<app>/e2e/`. They run the app
the way it deploys: `pnpm test:e2e` builds party-db and the app, serves both the page
and the Worker with `wrangler dev` on :8787, then opens two or three tabs on the
same room. Every app uses port 8787, so run them one at a time:

```sh
APP=example-react pnpm test:e2e
```

## Files

Paths are relative to `packages/party-db/`.

| File | Role |
| --- | --- |
| `src/protocol.ts` | wire contract: `WriteEvent` / `WriteBatch` / `SequencedBatch` / `WriteAck` / the subscribe and unsubscribe up-frames |
| `src/client/apply.ts` | `applyBatch(sink, batch)` — the client's batch-apply helper (drives TanStack's `sync`) |
| `src/client/sync-client.ts` | one stream + channel registry + `waitForSeq` settlement |
| `src/client/scopes.ts` | what each channel is subscribed to, whole or by slice, and how far each has got |
| `src/client/slices.ts` | which slices a live query's `where` needs |
| `src/client/seq-tracker.ts` | pure settlement: per-channel high-water mark, waiters, timeout |
| `src/client/pending-writes.ts` | which write POSTs are unanswered: `pendingWrites` / `onPendingWrites` / `whenIdle` |
| `src/client/keepalive.ts` | which write POSTs go out with `keepalive`, under the browser's limits |
| `src/client/guard-unload.ts` | `guardUnload` — a `beforeunload` listener held only while a write is pending |
| `src/client/collection.ts` | `definePartyCollection` + collection wiring |
| `src/client/party-db.ts` | `createPartyDb` / `partyTransport` — the headline API |
| `src/client/errors.ts` | `WriteError` / `TransportError` / `AuthError` / `ClosedError` / `DroppedError` — classified write, auth & lifecycle failures |
| `src/schema.ts` | the shared `{ name, key, schema }` collection interface (both sides) |
| `src/server/party-db-server.ts` | `PartyDbServer` — WS + `/write` + `commit()`; the thin subclass over the core |
| `src/server/core.ts` | `PartyDbCore` — the room's core functionality, for hosts that compose instead of subclass |
| `src/server/slices.ts` | `SliceRoutes` — which sockets watch which slice, rebuilt from saved slots after a wake |
| `src/server/access.ts` | the access policies: the write gate, the read filter, and the fan-out split (cookbook 5) |
| `src/server/auth.ts` | `authHooks(authorize)` — the lobby auth seam (connect + write) |
| `src/server/persistence.ts` | `PersistenceAdapter` seam (swap embedded SQLite ↔ D1 ↔ Postgres) |
| `src/server/sqlite-adapter.ts` | `SqliteAdapter` — structured CRUD + `RETURNING`; blob fallback |
| `src/server/d1-adapter.ts` | `D1Adapter` — the same, in your D1 (one atomic `batch()`) |
| `src/server/pg-adapter.ts` | `PgAdapter` — the same, in your Postgres (one `BEGIN…COMMIT`) |
| `src/server/statements.ts` | shared SQL builders; `toPg` renders `?` → `$n` for Postgres |
| `src/server/columns.ts` | schema → injection-safe column allowlist + value codec (SQLite + PG) |

Settled decisions and their rationale live in [`architecture.md`](./docs/architecture.md);
open questions and not-yet-built modes in [`unspecified.md`](./docs/unspecified.md).
