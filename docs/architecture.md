# party-db architecture

The decision record. Each section is one settled decision and why. Open
questions and not-yet-built modes live in [`unspecified.md`](./unspecified.md); a
survey of TanStack DB's other collection types and party-db's read-side
capabilities lives in [`collection-types.md`](./collection-types.md).

## 0. Goal: connect your TanStack DB collections to the database you already run

party-db is the connective tissue between a TanStack DB collection on the client
and your real relational database. You write `todos.insert()` on one client; every
other client's collection receives the row and re-renders. Everything in between —
the `POST`, the durable commit into your tables, the acknowledgement, the
ordering, and the fan-out — is ours, and it conforms to your database's structure,
its types, and its auth as it goes. Those are transparent to us: as long as we can
run CRUD (and, later, RPC) against your tables end to end, you keep TanStack DB as
both the first mile (`insert()`) and the last mile (the synced re-render), and we
fill in the middle.

**TanStack DB becomes your entire API.** Instead of writing API handlers on the
server and `onInsert/onUpdate/onDelete` on the client, you glue them together with
this. Your database still enforces its constraints; your `todos.insert()` still
goes to the server over a `POST` and is acknowledged before it fans out to the live
sync. You just don't write anything in between — you make your database enforce the
constraints you need, you make your Zod schemas match, and that is the connective
tissue.

**Server setup is as easy as defining TanStack DB collections.** The same Zod
schemas that already power TanStack DB now drive your production database too,
replicating writes up and back out to every consumer. "Near-zero config" is
literal: you pass Zod schemas, but you already needed those for TanStack DB.

**You write client code or server code, never the wire between them.** The
transport — the connection, the request shapes, where a token rides, the ack, the
fan-out — is ours; the client and the server never hand-shake through code you
author. The one exception is the ten-line server that wires it up (your
collections, and `authHooks(authorize)` if you gate the room): the *only* plumbing
you write, and so the only place the wiring can be wrong. That's why its
security-critical piece, auth, gets a dedicated
[test recipe](./cookbooks/07-testing-your-auth.md) — the extra mile on the one seam
that's yours.

The shape of it:

1. The client defines collections exactly as it would for any TanStack DB app
   (`definePartyCollection`) — minus the `onInsert/onUpdate/onDelete` plumbing,
   which is what we provide.
2. The server runs `PartyDbServer` on a Durable Object (a `PartyServer` plus the
   collection definitions), committing into the structured tables your app already
   uses.
3. The client passes a PartySocket connection and its schemas to `createPartyDb()`
   — live queries, optimistic writes, and confirmed sync all work.

Why push everything to the edges: the middle tier — server code between the UI and
the database — mostly does abstraction and glue, and it's worse at logic than the
database (constraints, triggers, RPCs, RLS) and worse at experience than the client
(live queries, optimistic transactions). party-db is glue that's *good at being
glue*: it pushes the abstractions into the database and the client and gets out of
the way — you write ordered optimistic ops on the client, and if they apply there
they're POSTed and applied in one DB transaction, no ORM and no middle-tier
round-trips.

## 1. Four persistence modes: uncontrolled → DO-SQLite → D1 → Postgres

There are four persistence modes, in a fixed order of increasing control — each one
hands the *database* more say over your data, and puts that data somewhere more of
your app can reach:

0. **Uncontrolled (blob).** The server stores rows as opaque `(k, data)` JSON keyed
   by PK and validates nothing (§5a). Zero config; no real schema underneath.
1. **DO-embedded SQLite.** Structured CRUD against your real, typed columns, your
   constraints judging every write — but private to the Durable Object.
2. **D1.** The same structured tables, now in a standalone database the rest of your
   app can read directly — other services, jobs, dashboards, not just party-db
   clients. This is the first mode whose tables sit *alongside* a more traditional
   app architecture rather than hidden inside the room (so long as the per-room /
   per-team privacy model fits your use case).
3. **Postgres.** The same structured tables in the database your whole company
   already runs. Its **write-path rung has landed** — `/write` commits into your PG
   tables with v1 semantics identical to modes 1–2 (resolved rows, the `_oplog`
   beside your data, `?since` deltas). Its *defining* second rung, a change-feed
   (WAL) so even writes that never came through us fan out, is still the v2 story
   (Roadmap). Until it lands, the one caveat every v1 mode carries applies here too:
   a write that bypasses `/write` — a cron job, another service, a trigger's
   side-effects beyond `RETURNING` — does not sync live.

**The one constraint: blob is mode 0, embedded-only.** A schemaless collection is
only supported on the embedded DO — on a shared, remote target (D1 or Postgres)
every collection must ship a schema, and a schemaless one is a configuration error
at `init()`. Mode 0's blob table is one *we* create and own, which is harmless in
the DO's private SQLite but would put an opaque, library-owned table inside the real
D1/Postgres your other services read.

**What does NOT change between modes: everything else in this document.** The wire
format (§2), `seq` and the `_oplog` (§6), optimistic→ack→settlement (§7), reconnect
deltas (§8), auth (§10) are all mode-invariant. A client cannot tell which mode its
room is in: the batches, the `seq`s, the reconnect protocol are identical. So moving
between modes is a **server-only migration** — swap the adapter, or give a
collection a schema and a real table — with no client change. (Corollary, a useful
on-ramp though not a destination: a collection can start uncontrolled and become
structured later, invisibly to every client.)

**Where v1 starts: mode 1.** Our first real target is a Durable Object that is both
the authority and the SQLite persistence behind an otherwise-transparent
partyserver, owning the WebSocket (down) and `POST /write` (up) for its room. Why a
DO: it is single-threaded and has transactional SQLite, which hands us total
ordering and durability for free. Other shapes (a trusting relay, PostgREST/SSE,
Supabase Realtime) are designs only, in `unspecified.md`. Keeping the library
tightly focused on extending PartyKit, our deployment target is theirs. Modes 1–2
(embedded, D1) are landed; mode 3's **write path** is landed too, and its WAL
change-feed — the reason to reach for Postgres — is the v2 story.

## 2. The wire format is TanStack DB's `write()` argument

Everything on the wire is a `WriteEvent` = `Omit<ChangeMessage, 'key'>` —
`{ type, value }`. The key is derived from `value` by the collection's `getKey`
and never travels.

Why: it is exactly what TanStack hands to a collection's `sync.write()`, so there
is no translation on either end — we ship what we apply.

This means that every consumer of the stream simply has to accept this `write`
payload format, pass the same tests, produce the same results, etc. This package
is meant to have the write-confirm-settle cycle land, at its terminus, in
Tanstack DB collections.

## 3. Many collections multiplex over one connection

Each batch carries a `channel` (= the table name). One socket serves N
collections; the client's `SyncClient` routes each incoming batch to the matching
collection by channel.

Why: one connection per room, not one per table.

## 4. Shared wire types + apply contract; per-target apply code

What every consumer shares is the wire format (§2) and the *contract* of applying
a batch: do its ops atomically, in order. The apply *code* differs per target, by
design — the client applies into a TanStack DB collection (`applyBatch` in
`src/client/apply.ts`, driving TanStack's `sync({begin,write,commit,markReady})`);
the server applies into SQLite via the `PersistenceAdapter` seam (`SqliteAdapter`,
inside one transaction over the whole POST); a future D1/Postgres target is another
adapter behind the same interface.

Why not one shared `applyBatch` on both sides: the server also mints `seq` and
wraps the *entire* multi-channel POST in a single transaction (§12) — a coarser
boundary than a per-batch begin/commit. Forcing both through one function would
fight the server's atomicity, not help it. The shared thing is the contract, not
the loop.

## 5. The server persists into structured tables that reflect your schema

Your relational schema is a stakeholder: other parts of your app and ecosystem
rely on its structure, types, performance profile, and the assurances it provides
(§1 mode 2 is where the rest of your app starts reading it directly). So
the server completes a write the way a web application does — a genuine
transactional commit the database's own constraints can accept or reject — and
hands back the **resolved** row the database actually wrote (defaults, generated
columns, serials, trigger effects), which is what fans out to everyone. Zod is
your first-line validation and your types on the client; the database is the
authority on the server. You keep the two in agreement by defining schemas that
match your tables — that agreement is the entire contract. In practice it's *one
collection interface* — `{ name, key, schema }` — defined once and imported on both
client and server; they may be distinct `clientCollection` / `serverCollection`
entities if their fill-in-value rules differ, but the interface is shared.

The schema also decides which columns leave the server. A column your table has and
your schema does not list is stored and never sent: not in a snapshot, a replay, the
fan-out or a write's answer. A schema with `.passthrough()` changes nothing here; only
the columns it names are sent. The key is always sent.

The list comes from a Zod object schema, `.refine()` included. A collection with no
schema (§5a), or with one we can't read columns from, such as a `.transform()`,
`.readonly()` or union, has no list to filter by. Its rows go out whole. The rule covers
the columns' values: a constraint error can still name one, and the contents of a JSON
column are sent as they are.

- **The core applies the rule** (`declaredOnly` in `access.ts`), so it holds for a custom
  adapter, and for `_oplog` entries logged while an older schema still listed the column.
- **The bundled adapters never log the column.** They drop it as they decode a row, and
  the core drops it from a delete's value and a `previousValue` before the write.
- **`commit()` returns filtered rows too** (§14), the same ones it broadcasts.
- **They still read with `SELECT *`.** Naming the columns would fail every read of a table
  that lacks one the schema lists, such as an optional field only the client uses.
- **Nothing writes an unlisted column through party-db.** The server writes only the
  columns the schema lists, so an unlisted one gets its value from the database.

`serverOnly: ['internal_note']` is for a column host code has to write. The schema lists
it, `commit()` can set it, and it is filtered everywhere an unlisted column is, the
`_oplog` and `commit()`'s own result included.

- **A client insert or update that names it is a 400.** Dropping the value instead would
  let the client believe it was stored. A delete's value and an update's `previousValue`
  may still hold it, because a tab opened before the column was made private has it.
- **It must be optional in the schema, with no default.** Client and server share the
  schema, so a required column would type a value that never arrives and fail every client
  insert, and a default would add the column to every client insert. The types refuse a
  required one, and the room refuses to start on either.
- **It cannot be the `key`, the `ownerColumn` or the `sliceBy` column.** The first places
  the row on the client; the other two route each frame, after the filter has run.
- **A client that may delete and insert can still clear it,** by deleting the row and
  inserting it again. The new row gets the database's default.
- **A `commit()` that changes only this column still sends an update.** Its row looks
  unchanged to clients, but they can tell that a write happened.

This ability to maintain transactional integrity means that what you currently
implement as RPC functions, where you write one table, and then another, and
another, in a specific order, that matters for the integrity checks in the
database -- these can be implemented with the same specificity on the client,
using Tanstack DB transactions. In the old way, the complexity was mixed on
the RPC handler and the DB rules; now we're encouraging you to move it into
the DB rules, and then write transactions that follow them.

The complexity it getting a little bit clarified, and a little bit just moved
from one place to another: from your RPC handler into the order in which you call
your TanStack DB operations (a `createTransaction`
for atomic grouping is an *optional* optimization) instead of in a bespoke RPC
handler. The server doesn't recompute or pre-judge it — it applies your batch in
order, in one transaction, and the database's constraints decide whether your
assumptions held. So the middle layer stays thin: Zod runs server-side only as a
cheap *error-sooner* gate (nicer messages, don't open a doomed transaction), never
as the correctness authority. Correctness is the database's — it always was the
real source of truth, even when something upstream pretended to be.

**Status:** **landed.** The server persists into your structured tables via the
`PersistenceAdapter` seam (`SqliteAdapter`): CRUD against your real columns,
`RETURNING` for the resolved row, your constraints judge, and a `{name,key,schema}`
interface shared by import. The schema-agnostic blob fallback (§5a) remains for
collections that ship no schema. We do **not** create or migrate your tables — you
bring them. Remaining edges: the server-side Zod error-sooner gate and the
serial-PK overlay-swap smoothing (both in [`unspecified.md`](./unspecified.md)).

### 5a. Uncontrolled mode — mode 0 (the shipped baseline)

Mode 0 (§1), and what shipped first. A collection opts out of
structure by shipping no readable schema: the server stores its rows as opaque
`(k TEXT PRIMARY KEY, data TEXT)` blobs keyed by PK (alongside the
`_oplog(seq INTEGER PRIMARY KEY AUTOINCREMENT, channel, ops)`) and validates
nothing — the client schemas still exist (TanStack DB needs them), the server just
doesn't read them. With client-minted UUID keys the resolved row equals the sent
row, so there's no reconciliation. Embedded-only by design (§1): we don't extend it,
and it's a configuration error on a remote target.

## 6. `seq` is the authority's commit-log position

`seq` comes from the `_oplog` AUTOINCREMENT. Because the DO is single-threaded
and the write is transactional, that rowid is a clean total order — read back in
the same transaction via `RETURNING seq`. It is typed as `Cursor`
(`number | string`) so another authority's position (e.g. a Postgres LSN) fits
later.

Why: we never invent a separate counter, and we only ever rely on `seq`
*equality* (settlement) and *order* (backlog) — never arithmetic.

**The `_oplog` lives beside your data — in the same database, wherever that mode
puts it (§1).** It is one table we own, auto-created, and the *only* footprint we
leave in your database — your own tables are never created, migrated, or altered. It
commits in the same transaction as your data, so the log and the rows it indexes
stay in lockstep. Its row at `seq` 0 is not an entry: it holds the room's epoch (§8b).

## 7. Optimistic → ack → settlement, flicker-free

A write moves through three phases: optimistic apply (instant), **ack** (the
`POST /write` HTTP response, carrying the assigned `seq`), and **settlement**
(the same batch arriving back on the stream). The write handler awaits its `seq`
on the stream (`SyncClient.waitForSeq`) before resolving, so the optimistic
overlay survives the ack→stream gap and then drops straight onto the synced row.

Why: resolving on the bare ack would drop the overlay before the authoritative
row arrived — a flicker. Electric calls this `awaitTxId`; we implement our own,
keyed on `seq`.

### 7a. A POST outlives its page, and "pending" ends at the answer

An unload cancels an ordinary `fetch`, so `partyTransport` sends each write with
`keepalive`. The browser caps those (64 KiB of bodies in flight per document in the
Fetch standard; 256 requests, and 512 KiB of URLs and headers, per top-level page in
Chromium) and answers one over the cap with a network error. `claimKeepalive` counts what
every transport on the page has in flight, stops at 16 KiB and 32 requests, and sends the
rest without it.

The room left over is for the page's other scripts, which we can't count. When they fill
it, the browser refuses a write that an ordinary `fetch` would have sent. We don't send
that write again without `keepalive`: the refusal looks the same as a connection that
dropped after the commit, and only the app knows whether a repeat is safe.

`pendingWrites()` and `whenIdle()` cover the POST, up to the server's answer, and not
settlement. They answer "can this page go away?", and after the answer the page can't
change whether the write commits. Waiting for the stream would also hold the app for the
whole settle timeout whenever a write never streams back (#84). Settlement stays with
`isPersisted`.

There is no option per write: the default covers every write, and a write is made with
TanStack DB's own API.

## 8. Reconnect is a delta, not a re-snapshot

A **scope** is what one subscribe covers: a whole collection, or one slice of it (§18).
The client keeps a cursor per scope, and every scope loads the same way. It sends
`{ subscribe, slice?, since? }`, and the room replays `_oplog WHERE seq > since` for that
scope, then a `ready` marker. With no `since`, the reply is a snapshot.

Why: a returning tab should receive only what it missed, not the whole room.

**A cursor per scope, because a load can be cut short.** With one cursor for the room, the
first channel's snapshot dated every channel, so a drop partway through a load left the
rest stale until retention forced a reload (#79). A scope's cursor vouches for that
scope's rows alone, and everything up to it has been applied:

- **While a scope catches up from its cursor, live ops for it are left out.** A socket is
  in the room's audience before its subscribes are answered, so the fan-out can arrive
  first. The reply is read later, so it carries that op again, behind the older ones the
  scope is missing. A scope with no cursor applies live ops: its snapshot replaces them.
- **An answered scope's cursor rises with every frame, for any collection.** The room
  sends in seq order, so a frame at seq 90 proves nothing at or below 90 is still to come.
  A quiet collection therefore stays inside the retention window while its socket is up.

An insert is written to the collection as an update, which TanStack upserts. Applying an
op twice is harmless, so a cursor only has to be a lower bound.

**The first subscribes ride in the connect URL**, one per unsliced collection, as
`?subscribe=<JSON>`. The room answers them with the connect, so a load costs no extra
round trip. It costs URL length: ≈100 encoded bytes per collection. partyserver keeps that
URL in the socket's hibernation slot, which the slices share (§18), so past 2.5 KiB, about 25
collections, the client dials with `?since=` instead (below). Slices go up as frames once
the socket opens, since a client can hold a hundred of them.

Each subscribe carries a `ref`, and the room echoes it on every batch of the reply. It
tells a reply from the fan-out, from the reply to a subscribe the client has replaced, and
from the reply to another client on the same transport.

**A connect without `?subscribe=` gets every unsliced collection**, from its one
`?since=<seq>`. That serves a transport of your own, and a client with many collections.
`since()` is the lowest cursor the collections hold, and undefined while one of them has
none; the room then sends them all whole, which empties a `snapshot: false` one. This replay has no `ref`, so a
write that overtakes it can still leave a gap, if the socket also drops before the replay
ends. To close that window, implement `sendFrame`, `isOpen` and `onOpen`, and put the
`subscribes()` that `subscribe` is then handed in the URL.

Compaction (see `oplogRetention`) bounds how far back a delta can reach. A cursor
older than the retained floor cannot be served as a delta — the rows in the gap are
gone from the oplog — so the server serves a *re-snapshot* instead: `replaySince`
returns `null` and the core sends `snapshot()`. A cursor newer than the newest entry gets
the same answer, and so does one from another epoch (§8b).

Retention defaults to 10,000 rows so a room's oplog can't grow unbounded; set
`oplogRetention = 0` for the old keep-everything behavior. Each `POST /write` is
likewise bounded by `maxWriteBytes` (1 MiB) and `maxWriteOps` (1,000) — both
class-field overridable, both answered with a 413 `WriteReject`. Per-identity
rate limiting is deliberately not here: that belongs in your `authorize` seam (§10).

A delta and a re-snapshot are different kinds of message, and the wire says which:
a delta **appends** to the client's state; a re-snapshot **replaces** it, sending a
`reset: true` causing the client collection to `truncate()` before marking `ready`.

A collection declared `snapshot: false` skips this one step. On connect it gets no
rows, only the `ready` marker at the room's seq, and tails from there. Everything
else above applies unchanged: the table, the `_oplog`, the delta, and the re-snapshot
when the cursor is older than retention. For this collection that is the same empty
batch, and it replaces: the rows it tailed go, because some may have been deleted in the
gap nobody can replay.

Prior art: TanStack DB's own SQLite persistence family
(`@tanstack/db-sqlite-persistence-core`, behind `browser-db-sqlite-persistence`
et al.) converged on the same design for its client-side cache — an `applied_tx`
log of resolved-value replay JSON keyed by a monotonic `seq`, pruned with a floor
below which `pullSince` answers "full reload required." Same log shape, same
cursor semantics, same fallback. We don't *use* it — it's a client cache journal,
not an authority log (§13): it owns `(key, JSON)` blob tables where our rows must
live in your real columns, and its driver assumes interactive transactions. But
the convergence is good evidence the shape is right, and its extra move — bail to
a re-snapshot when the delta itself is *large*, not just when it's gone — is worth
adopting someday.

### 8a. A collection that re-registers asks for its snapshot

Connecting is not the only moment a client needs state. TanStack DB garbage-collects
a collection once its last subscriber leaves (`gcTime`) and restarts sync on the next
access, which calls our `sync` again — a second `register` for the same channel, over
an **empty** collection. The rows went with the old one, so its cursor no longer
vouches for anything, and only a snapshot fills the restarted collection (#47).

So the client forgets the cursor when the collection goes, and the next register sends
`{ subscribe: <channel> }` up the socket, through the transport's optional
`sendFrame(frame)` hook (`partyTransport` implements it as a socket send). Subscribe and
unsubscribe (§18) are the **only frames a client writes on the WebSocket** — every write
goes up as a POST, which is what lets the socket hibernate.

It is the subscribe of §8, and gets the same answer: an ordinary snapshot batch for that
channel — `reset: true`, `ready: true` — to the **requesting connection alone**, so it
truncate-applies through the same path a stale-cursor re-snapshot does, and `isReady`
fires again. It goes through the same queue `connect` uses, so a
concurrent commit can't broadcast a newer seq to that socket before the snapshot
lands. A request naming a channel the room doesn't serve is dropped, like any frame
the server can't route (#48).

An app therefore does not need to pin its collections — the standing no-op
`subscribeChanges` that keeps GC from ever running (scribble-harness's workaround
for #47) is no longer a contract a consumer has to know about.

For a channel without `sliceBy`, a subscribe does not filter what that connection receives afterwards: every socket gets that channel's fan-out,
and the client drops it while no collection wants it. A `sliceBy` channel is the one that
routes per subscription (§18).

A transport that doesn't implement `sendFrame` degrades, and not gently: the
restarted collection still takes whatever streams in next, but nothing marks it
ready again until a reconnect reloads it, so it stays in `loading` and `preload()` does
not resolve. Implement the hook in a custom transport.

The frame is also the one party-db input no gate can reach. A POST passes the lobby
(§10) and the size caps; a connect passes the lobby and the client's reconnect
backoff; a frame on an already-open socket passes neither, and it is triggered by a
UI action rather than a network event. So a client that re-registers in a loop can
queue full-table reads ahead of the room's writes. Accepted pre-1.0, and named here
so it isn't rediscovered: the fix, when it's wanted, is to coalesce a channel's
in-flight request per connection rather than to rate-limit the door.

### 8b. A log that starts over gets a new epoch

A room's log can lose entries that clients have already seen: a Durable Object's storage
is wiped, or a database is recreated or restored from a backup. Its seqs then count up
again from a lower number, and a client's cursor names a different place in the new log.
Served as a delta, that cursor leaves rows on screen that no longer exist, and skips new
ones (#83).

So every log has an **epoch**, a random id for one life of the log. The adapter creates it
the first time it boots on a log without one, an existing room's included, and keeps it in
the `_oplog` at `seq` 0, which no write is ever given. Compaction and the replay floor
leave that row out. It is in the log and not in a table of its own because the two must be
wiped together, and because `_oplog` is the only table we own.

- **The room names its epoch** on every frame it sends and on every `WriteAck`. Every frame,
  because a hibernated room can wake over a new log with its sockets still open. Those
  clients learn of it from the next frame the room sends.
- **The client sends it back with each cursor**, as `since=<epoch>.<seq>`. Another epoch
  gets a snapshot. A bare seq names no epoch and is taken at its word.
- **When the epoch changes, the client forgets every cursor and settlement mark**, and asks
  again for each scope that is not already waiting for a reply. A write acknowledged under
  the old epoch settles on its collection's next frame.

**After you restore a backup, give the room a new epoch.** A restore brings the old epoch
back with the old log. The room can still tell that a cursor past its newest entry is
wrong, and answers it with a snapshot. It can't tell once new writes have passed that
cursor, so run this on the restored database:

```sql
DELETE FROM _oplog WHERE seq = 0
```

Then restart the rooms, since each one reads its epoch when it starts. For D1 and
Postgres, a deploy restarts them all. For a Durable Object's own storage, run the
statement inside the restored object, then `await ctx.storage.sync()` and `ctx.abort()`.
Every client reloads once.

An adapter of your own can implement `epoch()`. Without it, a room still catches a cursor
past its newest entry if the adapter's `replaySince` returns `null` for one.

## 9. Broadcast inline, after commit, before responding

`ws.send()` enqueues to the outbound buffer without awaiting receipt, so
broadcasting is a cheap synchronous loop over `ctx.getWebSockets()`. We do it
inline after the commit and before sending the HTTP response.

Why: deferring it (e.g. `waitUntil`) would let a concurrent `/write` broadcast a
later `seq` first; inline keeps broadcast order == seq order.

## 10. Auth: one check at the lobby, gating both doors

Auth is a single `authorize(req, ctx)` the room owner supplies, run at partyserver's
*lobby* (`onBeforeConnect` / `onBeforeRequest`, wired by `authHooks`) — in the Worker,
before the request reaches the Durable Object. It gates both doors into a room: the
socket open (`kind: 'connect'`, a read) and the POST (`kind: 'write'`). A rejected
connect is a plain 401 before the WebSocket upgrade; a rejected write is a
`WriteReject` the client rolls back like any other POST failure. Neither wakes the DO.

`authorize` returns a bare boolean, or `{ ok, status?, error? }` to choose the HTTP
status and a reason the client sees. `ctx` carries the resolved `{ kind, party, room }`,
so one check can branch per party or per room. A browser can't set headers on a WS
upgrade, so a connect token rides in `?token=` while the POST uses
`Authorization: Bearer`; `partyTransport({ token })` sends both and re-reads a function
token on every (re)connect.

Because the seam takes the raw `Request` and returns a verdict, *what* the auth is is
entirely yours. Verifying an external provider's JWT — here WorkOS AuthKit — is the
whole integration:

```ts
import { routePartykitRequest } from 'partyserver'
import { authHooks, bearer, type Authorize } from 'party-db/server'
import { jwtVerify, createRemoteJWKSet } from 'jose'

const JWKS = createRemoteJWKSet(new URL(jwksUrl)) // WorkOS's public keys; jose caches them
// jwksUrl comes from env, resolved inside fetch (bindings don't exist at module scope) — see cookbook 03

const authorize: Authorize = async (req, { room }) => {
  const token = bearer(req) ?? new URL(req.url).searchParams.get('token')
  if (!token) return { ok: false, status: 401 }
  try {
    const { payload } = await jwtVerify(token, JWKS) // local signature check, no per-request round-trip
    // the room IS the org id: you're in iff your token says you're in this org
    return payload.org_id === room ? true : { ok: false, status: 403, error: 'not your board' }
  } catch {
    return { ok: false, status: 401 } // bad or expired token
  }
}

export default {
  async fetch(req: Request, env: unknown): Promise<Response> {
    const response = await routePartykitRequest(req, env as never, authHooks(authorize))
    return response ?? new Response('not found', { status: 404 })
  },
}
```

Public-read/private-write is the same seam with a simpler body — `if (kind === 'connect')
return true`, then gate the write. Worked recipes for both are in
[`cookbooks`](./cookbooks/) (recipes 3–4).

Why the lobby, not the DO: it's the idiomatic Cloudflare/PartyKit place for *stateless*
credential auth. Running in the Worker means a reject costs nothing on the storage side
(no DO wake) and both doors share one check. Authorization that needs per-room DO
*state* is a separate, in-object concern; this seam is for verify-a-token / compare-a-
claim. The library validates nothing about your auth — it hands you the `Request` and
believes your verdict.

### 10a. Identity-aware writes on Postgres — RLS via injected claims

The lobby gate (§10) is coarse: "may this request touch this room." It cannot say
"this user may insert *this row* but not stamp someone else's id." On Postgres we get
that granularity for free by delegating to the database's own **Row-Level Security** —
we do not re-implement RLS in the library, we carry the caller's identity into the
write so Postgres' policies can enforce it.

The seam is `auth` on the server: `(req) => WriteIdentity | null`, resolved **fresh on
every POST** (a write never trusts a stale value). You verify the token — the library
validates nothing (§10) — and return the verified `{ claims?, role? }`. The `PgAdapter`
then, at the very top of the write transaction, injects them with the *function* form
of `SET LOCAL` — `SELECT set_config('request.jwt.claims', $1, true)` and, if a role is
given, `set_config('role', $2, true)`. Both are transaction-scoped (`is_local`), so
this rides the existing single cached connection with **no per-user pooling**; both are
*parameterized*, so the claims JSON and role name can never break out into SQL. Your
policies and owner-column defaults then read the claim —
`NULLIF(current_setting('request.jwt.claims', true), '')::json->>'sub'` — and the
database accepts or refuses the write. (The `NULLIF` guard is load-bearing: a
namespaced setting reverts to the *empty string*, not NULL, on a reused connection, and
a bare `''::json` throws.)

Two consequences make this real, not decorative:

- **The connection role must be RLS-subject.** A superuser, a `BYPASSRLS` role, or a
  table's owner *without* `FORCE ROW LEVEL SECURITY` skips every policy — the injection
  would then buy nothing. Point the adapter at an ordinary role that has DML on your
  tables (and on the library's `_oplog`) but owns neither.
- **An RLS denial is a clean rejection, not a 500.** Postgres raises SQLSTATE `42501`
  (insufficient_privilege) for a forged insert or a `WITH CHECK` your claims don't
  satisfy; `classifyError` maps it to **403** (distinct from the `23…` integrity class →
  409), and the server answers 403 at the wire so the client rolls its optimistic
  mutation back like any other reject. One honest asymmetry: an UPDATE/DELETE of a row a
  policy makes *invisible* raises no 42501 — you can't be refused a row you can't see. It
  matches 0 rows, so an update of one is the **missing-row** rejection (§16, 409) and a
  delete of one stays a no-op.
- **The anonymous case is fail-closed.** When `auth` is set but a POST resolves no
  identity (`auth` → `null`), the write is *not* run identity-less — which on a privileged
  connection would bypass RLS. The server rejects it **401** before any transaction opens.
  There is one deliberate latch to allow anonymous writes: naming an `anonRole`, which
  runs them as that role via `SET LOCAL role` — the server assigns it (nothing from the
  client is trusted, so there is no anonymous token to forge), and because only a role
  switch drops privilege it governs the write even on a privileged connection. `anonRole`
  is explicit config (never defaulted, never auto-detected — creating a DB role must not
  silently open the door) and is **verified at boot**: `onStart` throws unless the role
  exists, is assumable from the connection, and does not itself bypass RLS.

This is Postgres-native and write-only: SQLite/D1 have no RLS and ignore the injected
identity (a no-op there); a server that sets no `auth` behaves exactly as before.
Identity-aware *reads* (snapshot / backlog / fan-out filtering) are separate, later
work. The worked policy set, owner defaults, and role/grant setup are in
[cookbook 08](./cookbooks/08-postgres-rls.md).

## 11. Schemas are shared by import

Define the Zod/StandardSchema once and import it on both client and server. There
is no `/schemas` API, no version handshake, and no untyped/dynamic mode.

Why: a typed app already ships the TanStack DB client; withholding a few schemas
to save bytes is false economy. (A schema version-hash for drift detection is a
possible *later* addition — noted in `unspecified.md`.)

## 12. `persist` is the only binding; cross-collection atomicity is TanStack's

The one thing party-db adds beyond TanStack DB is `persist`: a `mutationFn` that
groups a transaction's `mutations` by channel into one `/write` POST and awaits
every assigned `seq`. The per-collection `onInsert`/`onUpdate`/`onDelete` handlers
*are* `persist` — a single `insert` is just a one-mutation transaction.

Cross-collection atomic writes therefore use TanStack's own
`createTransaction({ mutationFn: persist })`; there is no bespoke `write()`
function. The server commits the whole POST body in one `transactionSync`, so a
multi-collection write is all-or-nothing.

An explicit transaction bypasses the collection handlers and delivers all
mutations to the `mutationFn` in one call, so there is no double-write
(`test/settlement.test.ts` checks this against the installed `@tanstack/db`).

## 13. The authority is SQLite, not TanStack DB

On the server the sink is `ctx.storage.sql` driven by a small generic
`WriteEvent`→SQL adapter. TanStack DB — including its DO SQLite persistence
adapter — is a **client cache**: even when it runs *on the server*, it is a client
*of* some upstream authority, not the authority itself. That is precisely why it
cannot be the constraint/`RETURNING` authority or the persistence layer — and so
why we skip trying to use it as the server sink, reaching for `ctx.storage.sql`
(or a real database) directly. What's shared across sides is the wire protocol and
the apply contract (§4), not the apply code — the sinks differ.

## 14. A write the server authors goes through `commit`, not raw SQL

The write → `seq` → broadcast section is a protected method — `commit(batches, identity?)`
— and `onRequest` is only its first caller. A `PartyDbServer` subclass calls it for a
row its own host code produces: a job, an agent, a queue consumer running inside the
room's Durable Object. That write then gets seq assignment, the `_oplog` append, the
resolved rows and fan-out on exactly the terms a POST gets.

Writing those rows with your own `INSERT` instead splits the room. `snapshot()` reads
your real tables; `replaySince()` reads only the `_oplog` (§8). So a row written around
the oplog reaches a freshly-connecting client, never reaches an already-connected one,
and never appears in a reconnecting one's delta — two clients on one room diverge by
connection history and stay diverged until the next full snapshot.

Two properties come free with the queue `commit` shares with POSTs:

- **Ordering holds.** Same `serialize` queue, so broadcast order stays equal to seq
  order (§9) however host writes and POSTs interleave.
- **The auth layering is right.** `commit` sits *below* the HTTP path's size, shape and
  token checks, which is what a write the server itself authors wants: the caller is
  privileged host code, and `/write` keeps its own checks. Pass an `identity` to have
  Postgres' RLS judge the write anyway (§10a).

A database rejection **throws** out of `commit` rather than becoming a `Response`. The
HTTP path turns that into a 409/403/500; host code reports it however it reports its
own failures.

This covers a write authored **inside the room's DO**. A write from outside it — another
worker, a cronjob, `psql` — still never reaches the oplog, and that remains the v2 WAL
story (`postgres-todo.md`), not something `commit` can close.

## 15. The core is a module a host server composes

`PartyDbCore` (`src/server/core.ts`) holds the core functionality of a room:

- the adapter, which the host builds over its own storage
- `connect(send | conn, url, viewer?)` — the subscribes or the `?since` in the connect
  URL, `replaySince` vs `snapshot`, sent atomically through the write queue (§8), filtered to
  what the socket's user may read (§17)
- `broadcast(message, audience)` — the host's fan-out, handed the audience each
  frame is for: `'all'`, `'authed'`, `{ uid }`, or `{ role }` (§17)
- `handleWrite(req)` — the POST path: size/shape caps, the `auth` → `anonRole`
  identity gate (§10a), classification of database rejections
- `commit(batches, identity?)` — the write → seq → broadcast section (§14)

- `handleMessage(send | conn, message, viewer?)` — the frames a client sends up the
  socket, subscribe and unsubscribe (§8a, §18), answered through that same queue
- `connections` + `disconnect(id)` — optional: hand the core your party-db
  connections (and pass those same objects to `connect` / `handleMessage`) and it
  routes each write on a `sliceBy` collection to that slice's watchers itself (§18);
  without them, sliced writes go through `broadcast`
- `connectionsOf(audience)` — one audience's party-db connections. A collection
  whose read grant names an owner and a role, or several roles, requires it (§17)
- `resolveViewer(req)` — who a connecting socket belongs to, for the access
  policies (§17); the host pins it to the socket and passes it back in

`PartyDbServer` is a thin subclass over the core: its `onStart` builds the default
adapter and the core, `onConnect` / `onMessage` / `onRequest` forward to it, `commit`
delegates.
Every subclass knob (`createAdapter`, `auth`, `anonRole`, the caps) maps to a
constructor option on the core.

The core exists for the host that cannot subclass `PartyDbServer` — one that already
extends another partyserver `Server`, such as an agents-SDK `AIChatAgent`
(scribble-harness's Article Agent, the first consumer, #43). That host holds the core
instead: it constructs the core in its `onStart` over its own storage, calls
`init()`, and forwards its `onConnect` / `onMessage` / `onRequest` events. Forwarding
`onMessage` is what serves §8a's snapshot request and §18's slices; the first load and
every catch-up of an unsliced collection come with the connect, so a host that forwards
only the `url` still gets those. A host may forward every message,
since the core drops any frame that is not its own — but it forwards *as well as*
running its own dispatch, never instead of it, or the host loses its own protocol.
A `PartyDbServer` subclass that overrides `onMessage` chains with
`super.onMessage(conn, message)` for the same reason. The README section "A
Server that can't subclass holds the core instead" has the worked example; `Composed`
in `test/integration/worker.ts` is the tested copy.

The core owns no sockets. It hands frames to three host callbacks: the per-connection
`send` passed to `connect`, the per-connection `send` passed to `handleMessage`, and
the `broadcast` passed at construction. The frames
are the normal wire — raw `SequencedBatch` JSON, never wrapped — so a client cannot
tell a composed room from a subclassed one. Broadcast order equals seq order as long
as the `broadcast` callback sends synchronously (a plain `conn.send` loop does; don't
await in it).

A composed host usually serves other traffic on the same room (agents-SDK control
frames, chat streams). So the host can route without any app configuration, the
client marks every party-db request — the connect and the write POST — with
`?proto=party-db`, and the server exports `isPartyDbRequest(request | url)`. The host
tags marked connects (`getConnectionTags` → `['party-db']`), scopes its `broadcast`
callback to `getConnections('party-db')`, and hands marked POSTs to `handleWrite`.
A subclassed room serves only party-db traffic and ignores the marker.

The host owns that routing, and it has windows the host cannot always close. A
wrapper running before the host's `onConnect` can send a frame of its own to a
connection party-db is about to claim — the scribble-harness pilot's chat stream
does (mhsnook/scribble-harness#92). So the client drops any frame that is not a
`SequencedBatch` instead of buffering it under a missing channel (#48), which
makes a stray host frame noise rather than a leak.

We considered letting party-db frames share one socket with the host's own protocol,
and rejected it: the frames would need a namespace, which changes the wire and the
client for every mode. Routing whole connections by the marker gives the same
multiplexing with no wire change.

## 16. An update sends TanStack's `changes`, and must hit a row

Two halves of one decision: a client owns the columns it writes, and nothing else.

Neither half moves us off TanStack's own vocabulary. The wire type is still
`Omit<ChangeMessage, 'key'>` (§2), unchanged; `mutation.changes` is TanStack's own
record of what a mutation touched, and its docs hand exactly that to an API patch
call. Down the stream we still send the whole resolved row, which is valid under
either `rowUpdateMode` (their default, `partial`, merges it; `full` replaces). We set
`full`, because every insert is applied as an update (§8), and one over a key the client
holds must replace that row.

**Only the changed columns travel.** `toEvent` builds an update's `value` from
`mutation.changes` plus the key — never `mutation.modified`. The server already SETs
exactly the columns present in `value` (`structuredStmt`), so a one-column update
leaves every other column alone. Sending the whole modified row instead meant that a
writer touching `status` also wrote back its own copy of every other column,
reverting whatever a concurrent writer had changed there — a clobber nobody asked
for, from a client that never read the column it overwrote.

What this does NOT change: we still do not compare `previousValue` server-side. Two
writers touching the SAME column still resolve last-write-wins, and that stays the
documented semantics. This narrows the blast radius to the columns you actually wrote.

The blob store (§5a) has no columns to SET, so it does the same thing in JS: read the
stored document, merge the changed keys over it, write it back. The resolved op is the
merged document, exactly as structured mode returns the resolved row.

**An update that matches no row is a rejection.** No engine errors on a zero-row
UPDATE — it is a silent success everywhere — so the adapters raise `MissedUpdateError`
themselves and the whole POST rolls back. The writer gets **409** with
`code: 'missing-row'` (`WriteError.code` on the client), and no op for a row that does
not exist enters the `_oplog` or reaches a subscriber. Before this, such a write got a
seq, logged a phantom op, fanned it out, and settled as success — so a client whose row
had been deleted underneath it could never find out.

Three engines, one verdict, two mechanisms:

- **Embedded SQLite and Postgres** decide in JS, inside the transaction they already
  hold: an empty `RETURNING` result throws, and the transaction rolls back.
- **D1** has no interactive transaction — nothing can be decided mid-`batch()` — so the
  precondition travels as SQL. `updateGuardStmt` runs ahead of each UPDATE in the same
  batch: it writes nothing while the row exists, and violates `_oplog.channel NOT NULL`
  when it doesn't, which aborts the whole batch. `_oplog` is our table and every other
  write to it binds a real channel, so that violation has exactly one cause;
  `D1Adapter` reads it back and raises the same error. A rolled-back batch does not
  say which statement raised it, so the rejection names the channel when every update
  in the POST was in one, and the key when there was only one update — the client
  branches on `code`, not on that text.

**A delete is unaffected.** Deleting a row that is already gone is the state you asked
for, so it stays a success: the op is logged, fans out, and every client's
`syncedData.delete(key)` is a no-op on a key it no longer holds. The writer's
optimistic removal settles instead of rolling back and putting the row on screen again.

An update of a row your RLS policy makes invisible is a miss like any other (§10a) —
alice learns her write went nowhere, rather than believing it landed. A row that
becomes invisible to OTHER readers is the harder half: §17 covers the one shape it
knows, an `ownerColumn` reassigned, by fanning the prior row out as a delete. Any
other predicate (an unpublish, an archive) still needs per-connection filtering we
don't have — see [`unspecified.md`](./unspecified.md) → subscription/filtering.

## 17. Access policies: four choke points, judged in JS

A collection declares who may read, insert, update, and delete it — `access` and
`ownerColumn`, with the shorthands of cookbook 5. A verb's policy is one of the four
strings or a grant, `{ owner?: true, roles?: string[] }`, met by the row's owner or
by a viewer holding any of the roles. party-db enforces that declaration itself, the
same way on every adapter:

- **The uid** is the verified identity's `sub` claim, from the `auth` hook (§10a),
  and **the roles** are its `claims.roles`. Roles count only beside a uid.
  A write resolves both fresh. A socket resolves them once, at connect, from its
  upgrade request, and `PartyDbServer` pins them to the socket as partyserver tags
  (`party-db:uid:<uid>`, `party-db:authed`, `party-db:role:<role>`), which survive
  hibernation and index `getConnections(tag)`. A room whose reads are all public
  never calls `auth` on connect and tags nothing.
- **The write gate** runs before any transaction opens: each op's verb against its
  policy — `'none'` is a 403, and anything but `'public'` with no uid is a 401. A
  grant the writer holds a role for passes. Otherwise a role-only grant is a 403,
  and an `'owner'` policy or an owner grant is judged by the owner column: an
  insert stamps it from the uid when it is absent and refuses any other value
  (403); an update may not set it to someone else.
- **The prior row** is read inside the write queue, through the adapter's
  `readRows`, for every update and delete on a collection with an `'owner'` rule.
  It does two jobs, and they do not select the same ops — see "A row that changes
  hands" below.
- **The snapshot and the `?since` delta** carry only the rows the socket's user may
  read. A snapshot batch goes out even when it is empty, so the client's
  collection still truncates and turns ready; a delta batch with nothing visible
  is dropped.
- **The fan-out** keeps §9's single serialization for a public collection: the host
  gets one `broadcast(message, 'all')`. An `'owner'` batch splits into one frame
  per owner, each sent as `broadcast(message, { uid })`; `'authed'` goes out once
  as `broadcast(message, 'authed')`; a one-role grant goes out once as
  `broadcast(message, { role })`; `'none'` goes nowhere. Still synchronous,
  still inside the serialized section.
- **The write's answer** (`WriteAck`) lists only the batches the writer may read,
  so a client never waits on a seq that will not stream back to it (§7). A write
  to a collection the writer cannot read comes back with an empty `accepted`: the
  row is committed, and the client's optimistic copy drops with nothing to replace
  it. That is correct and it is also invisible — a write-only collection
  (`read: 'none'`) looks to the UI like a write that vanished.

### Roles: who gets a frame, and when a socket's identity changes

A read grant that names an owner and a role, or several roles, fans out per socket,
not per audience. One user can be in two audiences, such as an editor who owns the
note, and an audience split would send that socket the op twice. So the core needs
the host's `connectionsOf` (§15) for such a collection, and `init` refuses to start
without it. The core asks `connectionsOf` for one audience at a time, each role the
grant names and each owner in the batch, so a write costs the sockets that can read
it, not every socket in the room.

A socket's tags are the only record of who it is, and a client picks its own
connection id, which partyserver stores as a tag. So a connect whose id starts with
`party-db:` is refused before the socket is accepted (`assertConnectionId`). A room's
read rules name at most 7 roles, the number a socket can pin: the write's answer is judged by
the POST's roles, and a role the socket could not pin would acknowledge a seq that
never streams back.

A socket's identity is fixed at connect. When it changes, the room closes the
socket with `CLOSE_IDENTITY_CHANGED` (4001). A delta never takes back rows the old
identity could read, so the client does not try to repair what it holds. It starts
over: `SyncClient.reset`, which the app can also call after it signs in someone else.

A reset is two steps. The first drops everything held. The second loads fresh, and
by then a role change, a user switch and a sign-in look the same:

1. **Drop, on the event itself.** A 4001 restarts the client in its close handler,
   not on the next open, so a redial the lobby refuses leaves nothing behind.
   - The cursors of those collections are forgotten. The client owns them, beside the
     rows they vouch for, and the transport only reads them at dial time.
   - In-flight writes reject with `DroppedError`, and TanStack rolls their overlays
     back.
   - Until the next socket opens, frames from the old one are ignored and no
     subscribe is sent.
   - A collection with a `'public'` read is kept (`readsPublic`): everyone reads the
     same rows of it. It keeps its cursor too, so the redial replays what it missed.
   - Every other old collection is emptied, then detached. A query nobody rebuilds shows
     it empty, never the old rows. A sliced collection gets a delete per row, not a
     truncate: on an on-demand collection TanStack holds a truncate's deletes back
     until its subsets reload, and a retired collection never reloads.
2. **Load, into new collections.** Each `db` property that was emptied gets a fresh TanStack
   collection on the same `SyncClient`. It starts in `loading` and asks for its
   snapshot through the re-register path (§8a), or through its live queries' slices
   (§18). `onReset` tells the app to rebuild its queries on them.

Replacing the collection, rather than emptying it in place, is what gives the app a
real loading state: TanStack never moves a `ready` collection back to `loading`. It
also keeps the old identity's optimistic writes on the old object.

### A row that changes hands

A row can leave a viewer's reach without being deleted: reassign the owner column
and it is simply gone for whoever had it. The row as it stands AFTER the write
cannot express that — it names only the new owner. So the fan-out reads the row as
it stood BEFORE the write and sends to both: the new owner gets the row (as an
insert, since their collection has never seen the key, and with no `previousValue`,
because the former owner is not their business), and the old owner gets a delete.

That prior row is stamped onto the op — a delete carries it as its value, an
update as `previousValue` — so it rides into the `_oplog` and every later `?since`
replay routes the same way. Without it the miss is permanent, not a dropped frame:
the oplog entry names only the new owner, so a reconnecting client is never
corrected either, and the row sits on their screen until retention forces a full
snapshot.

This is why the prior row is read for two independent reasons, and why gating on
the write policy alone is wrong (`needsPriorRow`):

- **to authorize** — an `'owner'` update or delete must match the STORED owner, not
  the one the payload claims.
- **to route** — an `'owner'` READ has to know the prior owner, whatever the write
  policy says. A collection that reads as `'owner'` but deletes as `'authed'` lets
  a moderator remove anyone's row, and then the payload's owner column is the one
  thing that must not decide who hears about it.

A trusted host write through `commit()` (§14) skips the gate but still reads the
prior row, because it still has to reach the right sockets — which is what lets
host code reassign an owner at all.

### What it costs, and where the queue's guarantee stops

A room with no `access` or `ownerColumn` behaves exactly as before — no `auth`
call on connect, no tags, one broadcast to `'all'`. An enforced room pays the
`auth` hook once per connect, a JS filter over each snapshot and delta (the
adapters still read whole tables, as they already did), one prior-row read per
written channel that carries an owner update or delete, and one serialization per
owner in a batch instead of one per batch. Schema-less (blob) collections are
enforced the same way; the owner column is a key in the stored document.

The prior-row read and the write are two statements, not one. `serialize` makes
them atomic **with respect to this room**, which is the whole story on the DO's
embedded SQLite, where the DO is the only writer. It is NOT the whole story on D1
or Postgres, where the same tables are reachable by other services, jobs and
triggers (`pg-adapter.ts` says as much about the WAL rung). There, an owner
changed between the read and the commit is judged on the stale value. Closing that
means putting the owner predicate in the UPDATE and DELETE themselves and reading
only to tell a 403 from §16's 409 — check-then-write is racy, write-guarded-then-
explain is not. That is the same seam cookbook 6's compiled `WHERE` has to land
on, and it is not built.

**A user id is compared as text.** The `sub` claim is a string (JWT spec) and a
database's own user id is an integer as often as it is a uuid, so the two meet in
`idOf` rather than in your schema: `user_id` 1 owns what `sub` `"1"` owns. We never
ask you to change your tables to adopt a policy, and a `SERIAL` primary key is the
common case, not an exotic one. The stamped uid goes in as an ordinary bound value
— SQLite converts it by column affinity, Postgres by the target column's inferred
parameter type — so it lands as a real integer, not the text `'1'`. What is NOT an
id is nobody: null, a boolean, a document, `NaN`. They never stringify into an
owner (no `"null"`, no `"[object Object]"`).

Boot refuses what it cannot enforce as written: an `'owner'` policy with no
`ownerColumn`, an `ownerColumn` the schema lacks or types as something that cannot
be an id at all (a boolean, an object — it would match nothing and hide every row
from its own owner rather than fail), an `'owner'` policy on an adapter with no
`readRows`. In TypeScript the column's type is caught earlier still: `ownerColumn`
is typed `UidColumn<T>`, which keeps the string and number columns. A room that
declares policies but has no `auth` hook boots with a warning: every request is
anonymous.

It is roughshod RLS, not a security kernel. A socket keeps the uid and roles it
connected with until it reconnects. Owner by claims other than `sub` (`ownerColumns`),
SQL-side read filtering, and expression read rules (cookbook 6) are not built.

## 18. A collection can load by slice: one immutable column, routed by an index

A comments thread is a slice of one table. Loading every comment in the room to show
one thread is wasted bandwidth, and so is fanning every new comment out to every socket.
So a collection can name the column it is sliced by:

```ts
definePartyCollection({ name: 'comments', key: 'id', schema, sliceBy: 'thread_id' })
```

On the client that makes the collection TanStack DB's `syncMode: 'on-demand'` kind,
so a live query's `where` is the subscription, and there is no other API.
`eq(c.thread_id, id)` loads that thread; `inArray` loads several. TanStack calls
`loadSubset` with the query's `where` when the query starts and `unloadSubset` when it
goes away. `sliceTargets` (`src/client/slices.ts`) reads the slices out of that
`where` with TanStack's own `parseWhereExpression`:

- An equality or `inArray` on the `sliceBy` column narrows it.
- `and` intersects, and `or` unions.
- Anything else loads the whole channel.

Over-fetching is always safe here, because the live query still filters what it
shows. A collection without `sliceBy` is unchanged.

**The wire.** The client sends `{ subscribe: channel, slice?, since? }` and
`{ unsubscribe: channel, slice? }` up the socket. It is the subscribe of §8, for one slice.
The reply is ordinary batches ending in one marked `ready` and `slice`:

- the slice's delta after `since`, when the `_oplog` still holds it
- otherwise a snapshot read with `WHERE "<sliceBy>" = ?`, marked `reset`

A `reset` that names a `slice` replaces only that slice's rows on the client. The
client finds them in the rows TanStack holds from sync, not in the collection's own
`entries()`: those hide a row under an optimistic delete, and the row would come back once
that write settled. The read filter keeps a
`ready` batch even when it filters out every row, as it keeps a `reset` one: an
owner-only slice must not leave the client's load waiting forever.

**The client owns each slice's cursor.** Each slice is refcounted across the
queries that want it. When the last one lets go, the client unsubscribes and
remembers the slice's cursor. Re-opening the thread sends it as `since` and gets a delta.

A release waits one microtask before unsubscribing. TanStack reloads every subset
after a truncate as an unload/load pair, and that pair must not cost a round trip.
When the socket reopens, every live subscription goes up again, each from its own cursor.
A reset (§17) is the exception: it retires the collection with its subscriptions,
and the fresh collection's live queries subscribe with no cursor.

**Two client-side rules make over-delivery harmless:**

- A row for a slice the client isn't subscribed to is dropped.
- A query with no slice in its `where` holds the whole channel beside another query's
  slice. A replay for one leaves out an op the other already holds, so it cannot put an
  older version of a row back.

**Routing is an index, not a scan.** Durable Object tags are fixed when a socket is
accepted, and a socket has at most 10. A subscription changes after connect, so it
can't be a tag. With `connections` passed to `PartyDbCore`, the core keeps
`channel → slice → sockets` in memory (`SliceRoutes`, `src/server/slices.ts`). A
write looks up its row's slice and sends to those sockets, plus the ones watching the
whole channel. That costs O(watchers of that thread), not O(sockets in the room).

The index dies with the isolate, so each socket also saves its subscriptions in a
slot that survives hibernation. `PartyDbServer` uses partyserver's `conn.state`,
under `SUBSCRIPTIONS_KEY`. The first lookup after a wake rebuilds the index from
those slots, once.

The failure direction is chosen on purpose:

- If a socket's slot is missing, because the app replaced `conn.state` wholesale,
  that socket gets every sliced channel whole.
- Past `MAX_SUBSCRIPTIONS` slices of one channel, a socket's subscriptions to that
  channel fold into one whole-channel subscription.
- If a socket's subscriptions would outgrow the slot's budget (long slice values,
  many channels), every channel it watches folds to whole.

In these cases the cost is bandwidth, not a missed row. Edge 4 in
`docs/state-machines.md` names two exceptions.

A composed host (§15) that passes no `connections` still works. Sliced writes go out
through its `broadcast`, to the whole audience, and the client drops what it didn't
ask for.

**A delete reaches the slice its stored row is in.** A delete's value is the row the
client sent, which the database doesn't vouch for. On a sliced collection the core
reads the stored row first, inside the write queue, the same read an `owner` policy
uses (§17). The delete then fans out, and is replayed from the `_oplog`, by the
slice the database actually held the row in.

**The slice column never changes.** If a row could move from thread A to thread B,
the sockets watching A would hold a copy that nothing removes. That is the
move-in/move-out problem, and an immutable column removes it. An update that
carries the slice column is refused with a 400. TanStack sends only changed columns
(§16), so carrying it means changing it. Host code's `commit()` skips that check as
it skips every write gate. Mutable slice columns are the open work in
[`unspecified.md`](./unspecified.md).

**Access policies still decide what each socket sees.** Slicing narrows which rows
are sent; the read policy (§17) still filters them per viewer, in the reply and on
the fan-out. A `where` is not an access control.

**Not done.** `orderBy` and `limit` are ignored: a thread loads whole. A write to a
thread the writer isn't watching never streams back to them, so `waitForSeq` times
out and the optimistic row rolls back. That case was deliberately left out of the
first version.

## Layering

| Layer | What |
| --- | --- |
| Theirs (TanStack DB) | `Collection`, `createTransaction`, `mutate`, `isPersisted`, optimistic state |
| Ours (irreducible) | the `sync` down-binding + `persist` up-binding (wire + seq settlement) |
| Sugar | `createPartyDb` — bundles N collections + transport + `isConnecting` + `close` |

## Roadmap

**v0 — uncontrolled sync (shipped, done).** Mode 0 (§1): the client
mints UUIDs, the server stores rows as opaque blobs (§5a) and validates nothing, and
writes fan out to every subscriber over the same controlled transport as every
higher mode. The *data* is uncontrolled — no real database underneath — but it's a
real thing: a zero-config realtime collection store.

**v1 — controlled by your RDBMS (modes 1–2, §1: DO-embedded SQLite
*and* D1; both landed).** The server persists into structured tables, lets the
database validate
(constraints/FKs), and returns the full ack → echo of the *resolved* row — still
zero config. (A server-side Zod *error-sooner* gate is designed but not yet
shipped; the database is the only gate today.) Transactions live in your
TanStack DB transactions: we represent them in order, apply them in order, and
commit them to the database. You still reason about write order
— but only once, and it never forces you into RPCs where ordered CRUD would do,
into request waterfalls, or into loosening referential integrity: the write
transaction applies *inside the database*, where it always belonged, not at a
middle layer.

**v1 realtime covers the ops that come through us** — the collection ops the
`/write` handler commits. We capture their effect via **`RETURNING`**: on commit the
database hands back the *resolved* rows (defaults, serials, same-row trigger edits)
and those fan out. This holds on both mode-1 and mode-2 targets (§1); D1, being a
farther-away box, just makes persistence async — the atomic POST moves from
`transactionSync` to D1's `batch()`, and the DO serializes its write → `seq` →
broadcast section so concurrent POSTs don't interleave (10 people editing at once is
fine — the DO orders them). What v1 *can't* see, on either target, is a change that
never came through the room: a cronjob, another service, or a trigger's side-effects
on rows our statements didn't return. So avoid side-effecting triggers in v1, or
accept they won't sync live — until v2. Code running *inside* the room's own DO is the
exception, and the one we closed: it calls `commit()` (§14) and its rows sequence,
log and fan out like any other write. **Status:** all three v1 targets are landed —
embedded DO-SQLite, D1, *and* Postgres's write path. The D1 shape: the whole POST —
CRUD, `_oplog` append,
compaction — commits as one atomic `batch()`, with the resolved-op JSON assembled
by SQLite itself (so nothing needs a second write), `seq` from the oplog's
`RETURNING`, and `?since` deltas identical to embedded. The DO stays the room's
serializer and holds no adapter state of its own. Postgres is the *smaller* port,
not the larger: with real interactive transactions the shape is the embedded
adapter's — apply, decode the `RETURNING` row in JS, append the log, all inside one
`BEGIN…COMMIT` — so the only new parts are the dialect (`$n` placeholders, native
bool/`jsonb` codec, `BIGSERIAL` seq) and a single lazily-connected client from the
DO; constraint rejection classifies on the structured SQLSTATE + constraint name
the driver reports, not a message regex. Three documented trade-offs shared by the
remote targets (D1 and Postgres): each serves **one room per database** (rooms don't
see each other's writes — the fan-out is the room's own `/write` path, and neither
target's v1 rung tails a change feed; cross-room sharing is the v2 Postgres/WAL
story); both are **structured-only** (a schema-less collection is a configuration
error at `init()` — blob/uncontrolled is mode 0, embedded-only, §1); and, as with
any remote database, a POST that commits just before the DO dies leaves a
committed-but-unacked row that a retry of the same insert will 409 on — every other
client still converges via oplog replay on reconnect.

**v2 — all DB ops, via the WAL.** The real shift: instead of covering only what
comes through `/write`, we tail Postgres's logical replication and fan out *every*
committed change, whatever its origin — another service, a cronjob, and crucially
your own writes' **trigger/cascade side-effects**. That makes triggers
first-class: their effects don't come back with the ACK, but you know they'll arrive
on the stream, so you mock/pend/omit them in the UI and let them flow in —
fire-and-forget that actually works, and many RPCs collapse to "an insert plus some
triggers." (A shared database written by several services wants this too; a shared
D1 has no WAL to tail, so it's a Postgres story.) The rest of the bite: RPC support,
RLS conventions, the per-user (and other partitioned) collection types, the
read-slicing beyond §18's immutable equality (mutable slice columns, ranges),
a non-realtime `queryCollection` fallback for tables we can't tail, and — once two
or three databases coexist — a `db` that composes tables from different places, or
conventions for running two side by side (one realtime + global, one not), each
collection picking its transport. The plan for all of this is
[`postgres-todo.md`](./postgres-todo.md).

**v3 (horizon, not planned) — generate everything.** Point at your database, mark
tables public / per-user / per-team, and codegen a fully-typed `db` of typed
collections with typed insert/update, typed live queries, and RPCs. Change the
Postgres structure, re-run codegen, hover over `db`, and the new tables / columns /
functions are just there — maybe including cross-schema-version client/server
sync. The *only* place the "generate schemas/DDL" question lives; not in scope
before then.

**Along the way (v1.x / v2.x) — composing custom logic into these steps.** Where a
step genuinely needs more than CRUD-plus-triggers: a tRPC or Supabase adapter,
first-class prepared statements, server functions. Escape hatches that compose with
the pipeline rather than reintroducing a fat middle tier.
