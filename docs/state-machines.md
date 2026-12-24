# party-db state machines

party-db declares almost no state enums. Its state lives in sets, flags, counters,
socket tags and the `_oplog`, and each machine's transitions are spread across
several handlers. This file names each machine, says where its state lives, and
lists its states, transitions and invariants.

If you change a handler named here, update its machine in the same commit. The
decision record for why each machine looks the way it does is
[`architecture.md`](./architecture.md); this file only says what the states are.

| # | Machine | Side | State lives in | Explicit? |
| --- | --- | --- | --- | --- |
| 1 | [Down-stream socket](#1-down-stream-socket) | client | PartySocket's `readyState`, `shouldReconnectOnClose` | half: PartySocket owns it |
| 2 | [SyncClient lifecycle](#2-syncclient-lifecycle) | client | `transport`, `restarting`, `waitingForOpen`, `generation` | no |
| 3 | [Channel registration](#3-channel-registration) | client | `sinks`, `pending`, `torndown`, `awaitingSnapshot`, `slicedChannels` | no |
| 4 | [Collection status](#4-collection-status) | client | TanStack DB's `CollectionStatus` | yes, TanStack's |
| 5 | [Slice subscription](#5-slice-subscription) | client | `ChannelSlices.entries`, `.cursors`, `.retired` | no |
| 6 | [Settlement waiter and the cursors](#6-settlement-waiter-and-the-cursors) | client | `SeqTracker`, `SyncClient.received` | no |
| 7 | [A write, client side](#7-a-write-client-side) | client | TanStack's `TransactionState`, plus `persist` | half |
| 8 | [Room boot](#8-room-boot) | server | `PartyDbCore.init`, `PartyDbServer.onStart` | no |
| 9 | [The serialize queue](#9-the-serialize-queue) | server | `PartyDbCore.queue` | no |
| 10 | [A socket, server side](#10-a-socket-server-side) | server | partyserver connection, its tags and `state` | no |
| 11 | [Connect cursor and the `_oplog` window](#11-connect-cursor-and-the-_oplog-window) | server | `_oplog` rows, `?since` | no |
| 12 | [Slice routes](#12-slice-routes) | server | `SliceRoutes`, each socket's `SUBSCRIPTIONS_KEY` slot | no |
| 13 | [A POST /write](#13-a-post-write) | server | the call stack of `handleWrite` | no |
| 14 | [Row visibility per viewer](#14-row-visibility-per-viewer) | server | the prior row stamped on each op | no |
| 15 | [Postgres connection](#15-postgres-connection) | server | `PgAdapter.client` | no |

[Edges the machines leave open](#edges-the-machines-leave-open) lists the cases I found
no transition for. Read it before you rely on one of these machines in a new place.

## The frames that drive the client

Every client machine below reacts to the same down-stream frames. Each frame is a
`SequencedBatch` (`src/protocol.ts`); its flags say which kind it is.

| Frame | Flags | The room sends it for | The client |
| --- | --- | --- | --- |
| delta | none | the fan-out, and a `?since` replay | appends the ops |
| snapshot | `reset`, `ready` | a cursorless or stale connect; `{ subscribe }` on an unsliced channel | truncates the channel, appends, marks it ready |
| slice snapshot | `reset`, `ready`, `slice` | a slice subscribe with no usable `since` | deletes that slice's rows, appends, marks ready, settles the slice |
| slice marker | `ready`, `slice`, no ops | a slice subscribe with a usable `since`, after its delta | marks ready, settles the slice |
| tail marker | `reset`, `ready`, no ops | the snapshot of a `snapshot: false` collection | truncates, except on a public tail collection (see [edges](#edges-the-machines-leave-open)); marks ready |

The read filter (`visibleTo`) never drops a `reset` or `ready` frame. It empties the
ops instead, so a load that waits on the frame still settles.

The client sends two frames up: `{ subscribe, slice?, since? }` and
`{ unsubscribe, slice? }`. Every write goes up as a POST.

---

## Client

### 1. Down-stream socket

`partyTransport` (`src/client/party-db.ts`) wraps one PartySocket. PartySocket owns
the states; party-db adds the 1008 rule and the listeners.

```mermaid
stateDiagram-v2
    [*] --> Connecting
    Connecting --> Open: upgrade accepted
    Connecting --> Retrying: upgrade refused or network error
    Open --> Retrying: close, any code but 1008
    Open --> AuthClosed: close 1008
    Retrying --> Connecting: after backoff
    AuthClosed --> Connecting: reconnect()
    Open --> Connecting: reconnect()
    Connecting --> Closed: close()
    Open --> Closed: close()
    Retrying --> Closed: close()
    AuthClosed --> Closed: close()
    Closed --> [*]
```

- **Every dial** runs the `query` function again: `?proto=party-db`, `?since=` from
  the SyncClient's cursor (omitted when it is undefined), and `?token=`.
- **On close**, the close listeners run first, then the auth listeners. A 4001
  (`CLOSE_IDENTITY_CHANGED`) restarts the SyncClient inside this handler (machine 2),
  so the redial that follows already reads an undefined cursor.
- **1008 stops the redial.** `shouldReconnectOnClose` refuses it, and every
  `onAuthError` listener gets an `AuthError`. The party-db server never sends 1008:
  an app's own room-side check does.
- **A lobby refusal is not 1008.** `authHooks` refuses the upgrade with an HTTP status
  before a socket exists. The browser reports that as close 1006, so PartySocket keeps
  redialing with backoff.
- **`reconnect()` leaves AuthClosed.** PartySocket's `reconnect` sets
  `_shouldReconnect` back to true. The SyncClient calls it from `reset()`.
- **`close()` is final.** It clears the auth listeners, and the SyncClient drops its
  reference to the transport, so nothing calls `reconnect()` afterwards.

### 2. SyncClient lifecycle

`SyncClient` (`src/client/sync-client.ts`). No field names the state; read it from
these:

| State | `transport` | `restarting` | `waitingForOpen` |
| --- | --- | --- | --- |
| Live | set | false | false |
| Restarting | set | true | any |
| Gated | set | false | true |
| Closed | undefined | false | false |

```mermaid
stateDiagram-v2
    [*] --> Live: new SyncClient
    Live --> Restarting: close 4001, or reset()
    Gated --> Restarting: close 4001, or reset()
    Restarting --> Gated: transport has onOpen
    Restarting --> Live: transport has no onOpen
    Gated --> Live: socket open
    Live --> Live: socket open
    Live --> Closed: close()
    Gated --> Closed: close()
    Closed --> [*]
```

**Entering Restarting** (`restart` → `drop`) does all of this, in this order:

1. Bumps `generation`, so a POST in flight resolves to `DroppedError` (machine 7).
2. Forgets the cursor (`received = undefined`).
3. Rejects every settlement waiter with `DroppedError` and forgets every mark.
4. Clears `pending`.
5. Empties and detaches every non-public channel (machine 3). A sliced channel gets a
   delete per row instead of a truncate, and its `ChannelSlices` retires (machine 5).
6. Calls the `onReset` listeners. `createPartyDb`'s listener runs `renew`, which puts a
   fresh TanStack collection in each emptied `db` slot and retires the old one.

Errors from step 5 and step 6 are collected and thrown together after the last step,
so one bad listener does not stop the others.

**Leaving Restarting.** `reset()` calls `transport.reconnect()` in a `finally`, even
when a listener threw. A 4001 needs no call: PartySocket redials on its own.

**While Gated**, `route` ignores every down frame and `sendFrame` drops every up
frame. The old socket may still deliver frames that belong to the old identity.

**On every open**, Gated or Live, the client resends `{ subscribe }` for each channel
in `awaitingSnapshot`, and every slice subscription (machine 5). A new socket holds
no subscriptions.

Guards:

- `reset()` throws `ClosedError` when Closed.
- `reset()` throws when the transport has no `reconnect`.
- `reset()` throws when called from an `onReset` listener (`restarting` is true).
- `send()` and `waitForSeq()` reject with `ClosedError` when Closed.

### 3. Channel registration

Per channel, in `SyncClient`. An unsliced channel and a sliced one follow different
machines.

**Unsliced channel.**

```mermaid
stateDiagram-v2
    [*] --> Unseen
    Unseen --> Registered: register, replays pending
    Registered --> TornDown: TanStack cleanup
    TornDown --> AwaitingSnapshot: register, sends subscribe
    AwaitingSnapshot --> Registered: reset and ready frame
    AwaitingSnapshot --> TornDown: TanStack cleanup
    Registered --> TornDown: SyncClient reset, non-public
    AwaitingSnapshot --> TornDown: SyncClient reset, non-public
```

| State | Lives in | A down frame for this channel |
| --- | --- | --- |
| Unseen | nowhere | buffers in `pending` |
| Registered | `sinks` | applies |
| AwaitingSnapshot | `sinks` and `awaitingSnapshot` | applies; each socket open resends `{ subscribe }` |
| TornDown | `torndown` | is dropped, if the transport has `sendFrame`; otherwise buffers in `pending` |

- **Stale cleanup.** TanStack can call an old sink's cleanup after the channel
  registered again. The cleanup checks `sinks.get(channel) === sink` and does nothing
  for an old sink.
- **A public channel survives a reset.** `drop` skips it, so it stays Registered, and
  the redial's cursorless snapshot replaces its rows in place.
- **Without `sendFrame`**, AwaitingSnapshot never ends: nothing asks for the snapshot,
  and only a `reset` + `ready` frame leaves the state. The collection stays `loading`
  (architecture §8a).
- `close()` clears every set.

**Sliced channel.** `declareSliced` runs at wiring time, so the channel is Declared
before any frame arrives.

```mermaid
stateDiagram-v2
    [*] --> Declared
    Declared --> Live: registerSliced, marks ready at once
    Live --> Declared: TanStack cleanup, unsubscribes every slice
    Live --> Declared: SyncClient reset, retires its slices
```

A sliced channel never enters `torndown` or `pending`. While Declared, its frames are
dropped. Its rows arrive only through slice subscriptions (machine 5).

### 4. Collection status

TanStack DB owns `CollectionStatus` (`idle | loading | ready | error | cleaned-up`).
party-db drives two of its transitions.

```mermaid
stateDiagram-v2
    [*] --> idle
    idle --> loading: first query or preload starts sync
    loading --> ready: markReady
    ready --> cleaned_up: gcTime after last subscriber
    loading --> cleaned_up: gcTime after last subscriber
    cleaned_up --> loading: next access restarts sync
```

- **`markReady`** fires from `applyBatch` on any frame with `ready`. A sliced
  collection is marked ready in `registerSliced`, before any slice loads; its loads
  settle through `loadSubset` instead.
- **A restarted sync** is a second `register`: machine 3's TornDown → AwaitingSnapshot.
- **`ready` never returns to `loading`.** This is why a reset replaces each collection
  instead of emptying it in place: the fresh collection gives the app a real loading
  state.
- party-db never moves a collection to `error`.

### 5. Slice subscription

`ChannelSlices` (`src/client/slices.ts`), one per registered sliced channel. Each
subscription key (`subscriptionKey`: `*` for the whole channel, `=<id>` for a slice)
has its own machine.

```mermaid
stateDiagram-v2
    [*] --> Absent
    Absent --> Loading: acquire, sends subscribe
    Loading --> Loaded: ready frame for this key
    Loading --> Releasing: release, refs reach 0
    Loaded --> Releasing: release, refs reach 0
    Releasing --> Loading: acquire before the microtask, if it was loading
    Releasing --> Loaded: acquire before the microtask, if it was loaded
    Releasing --> Absent: microtask, sends unsubscribe
    Loaded --> Loaded: socket open, resends subscribe from room high
    Loading --> Loading: socket open, resends the same subscribe
```

| State | `entries` | `refs` | `loaded` | `since` |
| --- | --- | --- | --- | --- |
| Absent | no entry; maybe a cursor in `cursors` | – | – | – |
| Loading | entry | ≥ 1 | false | the remembered cursor, or none |
| Loaded | entry | ≥ 1 | true | none, until the next socket open |
| Releasing | entry, microtask queued | 0 | either | unchanged |

- **Acquire from Absent** takes the remembered cursor out of `cursors` and sends it as
  `since`, so the reply is a delta when the room still holds it.
- **Loading → Loaded** resolves the waiters only after TanStack's commit receipt
  resolves, which is when the rows are visible. A rejected receipt rejects them.
- **Releasing → Absent** remembers a cursor: the room high-water mark if Loaded, or
  the `since` it was still asking from if Loading. It resolves (not rejects) any
  waiters, then sends the unsubscribe.
- **The microtask** exists because TanStack reloads every subset after a truncate as an
  unload/load pair. That pair must not cost a round trip.
- **A whole-channel `reset` frame** (no `slice`) clears every remembered cursor: the
  rows they pointed at are gone.

The whole `ChannelSlices` has two exits:

- **`dispose()`**, on TanStack cleanup, resolves every waiter, sends an unsubscribe
  per entry, and forgets every cursor.
- **`dispose(error)`**, on a SyncClient reset or close, rejects every waiter with that
  error and sends nothing. The instance is then retired: every later `acquire` rejects
  with the same error, so a query still built on the old collection cannot subscribe
  on the next socket.

### 6. Settlement waiter and the cursors

`SeqTracker` (`src/client/seq-tracker.ts`). One machine per `waitForSeq` call:

```mermaid
stateDiagram-v2
    [*] --> Settled: channel mark already at or past seq
    [*] --> Pending
    Pending --> Settled: observe raises the channel mark to seq
    Pending --> TimedOut: settleTimeoutMs elapses
    Pending --> Rejected: rejectAll on close, or reset
    Settled --> [*]
    TimedOut --> [*]
    Rejected --> [*]
```

The default timeout is 30 s; `Infinity` disables it. A close rejects with
`ClosedError`; a reset rejects with `DroppedError`.

The client keeps two cursors, and they advance on different events:

| Cursor | Advances on | Used for | Cleared by |
| --- | --- | --- | --- |
| `SyncClient.received` | every frame `route` accepts: applied, buffered, or dropped as unwanted | `?since` on every dial | a reset |
| `SeqTracker` channel marks and room mark | every frame applied to a sink | settlement; the room mark is a released slice's cursor | a reset |

Both only move up. `received` counts buffered frames because a reconnect from the
applied mark alone would replay a buffered insert, and applying it twice throws a
duplicate-key error. Neither cursor advances while machine 2 is Gated.

### 7. A write, client side

TanStack's `TransactionState` (`pending → persisting → completed | failed`) is the
outer machine. `persist` (`src/client/collection.ts`) is what runs during
`persisting`, and it decides between `completed` and `failed`.

```mermaid
stateDiagram-v2
    [*] --> Grouping: TanStack calls persist
    Grouping --> Failed: a mutation on a retired collection
    Grouping --> Completed: no managed mutations
    Grouping --> Posting: SyncClient.send
    Posting --> Failed: client closed, ClosedError
    Posting --> Failed: no response, TransportError
    Posting --> Failed: non-2xx, WriteError
    Posting --> Failed: a reset during the POST, DroppedError
    Posting --> Settling: 2xx ack
    Settling --> Completed: every accepted seq streams back
    Settling --> Failed: timeout, reset, or close
    Completed --> [*]
    Failed --> [*]
```

- **`Failed` rolls the optimistic overlay back.** TanStack does that, and rejects
  `isPersisted.promise` with the same error instance.
- **Failed after Posting is not "not written".** A `DroppedError` from a reset, or a
  settlement timeout, can follow a commit. The committed row still arrives on the
  stream or on the next reconnect, if the writer may read it.
- **`ack.accepted` lists only what the writer may read.** The server filters it
  (machine 13, step 16), so Settling never waits on a batch that would never stream
  back.
- **A write to a slice the writer isn't watching** times out in Settling. This is
  known and left out of §18's first version.
- Only `TransportError` is retriable. party-db never retries a write itself.
- **`pendingWrites()` counts the writes in Posting** (`src/client/pending-writes.ts`). A
  reset or a `close()` does not end Posting: the write stays counted until the server
  answers or the POST fails.
- **An unload cancels Posting** only for a write sent without `keepalive`: the option is
  off, or the page was at `claimKeepalive`'s limits.

---

## Server

### 8. Room boot

`PartyDbServer.onStart` → `new PartyDbCore` → `PartyDbCore.init` (`src/server/core.ts`).
It runs on every Durable Object start, including each wake from hibernation.

```mermaid
stateDiagram-v2
    [*] --> CheckingAccess: init
    CheckingAccess --> Failed: a declaration the room cannot enforce
    CheckingAccess --> InitAdapter
    InitAdapter --> Failed: adapter.init throws
    InitAdapter --> ProbingAnonRole: anonRole is set
    InitAdapter --> Serving: no anonRole
    ProbingAnonRole --> Failed: verifyAnonRole throws
    ProbingAnonRole --> Serving
```

`checkAccessConfig` fails the boot for any of these:

- an access declaration with an unknown key, policy or grant shape
- an `'owner'` rule with no `ownerColumn`
- an `ownerColumn` the schema lacks, or types as something that cannot be a user id
- an `'owner'` rule or `sliceBy` on an adapter without `readRows`
- read rules that name more than 7 roles (`MAX_ROLE_TAGS`)
- a per-socket read grant with no `connectionsOf`

It only warns when collections declare access but the room has no `auth` hook.

`adapter.init` creates `_oplog` (and the blob tables, on embedded SQLite). D1 and
Postgres fail here on a collection with no readable schema. `verifyAnonRole` runs on
Postgres only.

The slice index (machine 12) is not built here. It is built on first use, after each
start.

### 9. The serialize queue

`PartyDbCore.serialize`. One promise chain per core, so one per room.

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Running: a section is queued
    Running --> Running: the next queued section starts
    Running --> Idle: the last section settles
```

- **Sections:** `connect`, a subscribe frame, an unsubscribe frame on a sliced channel,
  and `commitSection` (both a POST and a host `commit()`).
- **A section starts after the previous one settles**, success or failure
  (`queue.then(fn, fn)`). A failed section never blocks the next one.
- **Outside the queue:** everything in `handleWrite` before the commit (size, shape,
  auth, the payload half of the write gate), and the ack after it.
- **The invariant:** send order equals seq order. It holds as long as `broadcast` and
  `conn.send` send synchronously, which a plain loop over sockets does.

### 10. A socket, server side

`PartyDbServer` (`src/server/party-db-server.ts`) over partyserver. A composed host
(§15) wires the same steps itself.

```mermaid
stateDiagram-v2
    [*] --> Lobby: upgrade request
    Lobby --> Refused: authorize says no
    Lobby --> Tagging: authorize says yes
    Tagging --> Refused: connection id starts with party-db
    Tagging --> Connecting: viewer resolved and pinned as tags
    Connecting --> Live: delta or snapshot sent, slice routes reset
    Live --> Hibernated: isolate evicted
    Hibernated --> Live: a message or a write wakes the room
    Live --> Closed: client closes, or a send fails
    Live --> Closed: reconnectUser sends 4001
    Refused --> [*]
    Closed --> [*]
```

- **Tagging** (`getConnectionTags`) resolves the viewer once, with the same `auth` hook
  writes use. A hook that throws, or a room with no private reads, resolves anonymous.
  The viewer becomes tags: `party-db:authed`, `party-db:uid:<uid>`, up to 7
  `party-db:role:<role>`. A uid too long for a tag pins nothing and reads as anonymous.
- **The viewer is fixed for the socket's life.** The only way to change it is to close
  the socket; `reconnectUser(uid)` does that with 4001, and the client starts over
  (machine 2).
- **Connecting** runs `core.connect` in the queue (machine 11 picks delta or snapshot),
  sends only unsliced channels, then records the socket in the slice index with no
  subscriptions.
- **What survives Hibernated:** the tags (the viewer) and `conn.state` (the slice
  subscriptions). The in-memory slice index does not. The first lookup after the wake
  rebuilds it (machine 12).
- **On Closed**, `onClose` calls `core.disconnect(id)`. A send that throws during a
  sliced fan-out removes the socket from the index too.

### 11. Connect cursor and the `_oplog` window

The `_oplog` is durable state (CLAUDE.md, "Three kinds of contract"). Its rows form a
window `[min, max]`. Each write transaction appends one row per batch, then compacts:
`DELETE FROM _oplog WHERE seq <= MAX(seq) - retention`. The default retention is
10,000 rows; 0 keeps every row. SQLite and D1 seqs are contiguous (`AUTOINCREMENT`);
Postgres seqs have gaps (`BIGSERIAL` burns numbers on rollback), and nothing depends on
contiguity.

A connect classifies its cursor like this (`PartyDbCore.connect`, `cursorParam`,
`replaySince`):

```mermaid
stateDiagram-v2
    [*] --> Parse: since query param
    Parse --> Snapshot: missing, or not a non-negative integer
    Parse --> FloorCheck: integer cursor
    FloorCheck --> Snapshot: since plus 1 is below min
    FloorCheck --> Delta: otherwise
    Snapshot --> [*]: reset and ready per channel
    Delta --> [*]: oplog rows after since, possibly none
```

A subscribe frame on a sliced channel runs the same classification for one channel
(`answerSubscribe`). Its delta ends in a slice marker; its snapshot is one slice
snapshot.

A delta connect sends no `ready` marker. It doesn't need one: a client holds a cursor
only after a cursorless connect, and that connect's first frames are a snapshot with
`ready` for every unsliced channel. A reset clears the cursor, so the same holds after
one.

### 12. Slice routes

`SliceRoutes` (`src/server/slices.ts`), built only when the host passes `connections`
and some collection sets `sliceBy`. Each socket has one subscription list, held in two
places: the in-memory index and the socket's hibernation slot (`SUBSCRIPTIONS_KEY` in
`conn.state`). `save` writes the slot first, then the index, so the index never claims
what a rebuild would not find.

```mermaid
stateDiagram-v2
    [*] --> Unindexed
    Unindexed --> Indexed: connect, list is empty
    Unindexed --> Indexed: first lookup after a wake, list from the slot
    Unindexed --> Indexed: first lookup after a wake, no slot, every sliced channel whole
    Indexed --> Indexed: subscribe or unsubscribe
    Indexed --> Unindexed: close, or a failed send
```

Inside Indexed, a subscribe can fold the list:

- **More than 100 slices of one channel** (`MAX_SUBSCRIPTIONS`): that channel folds to
  one whole-channel subscription.
- **More than 8 KiB of list** (`MAX_SLOT_BYTES`): every channel in it folds to whole.

Both folds, and the missing-slot rebuild, fail toward sending too much. The client
drops rows for slices it didn't ask for. A fold lasts until the socket reconnects (see
[edges](#edges-the-machines-leave-open)).

An unsubscribe runs in the queue behind any subscribe the socket sent first. An
unsubscribe for an unsliced channel, or on a host without `connections`, is dropped.

### 13. A POST /write

`authHooks` (`src/server/auth.ts`) and `PartyDbCore.handleWrite`. It is a pipeline with
one exit per gate, in this order:

| Step | Gate | Refusal |
| --- | --- | --- |
| 0 | lobby `authorize`, POST only, before the DO wakes | its status (default 401), body drained |
| 1 | method is POST | 404 |
| 2 | `content-length` within `maxWriteBytes` | 413, body drained |
| 3 | body text within `maxWriteBytes` | 413 |
| 4 | body parses as JSON | 400 |
| 5 | body is an array | 400 |
| 6 | each batch names a served channel, and `ops` is an array | 400 |
| 7 | total ops within `maxWriteOps` | 413 |
| 8 | each op passes `isWritableOp` | 400 |
| 9 | no update carries a `sliceBy` column (unless it is the key) | 400 |
| 10 | the `auth` hook does not throw | 401 |
| 11 | an identity resolved, or `anonRole` is set, or there is no `auth` hook | 401 |
| 12 | `gateWrite`: each op's verb against its policy; stamps an owner insert | 403 on `'none'`; 401 for an anonymous writer on any other non-public rule; 403 on a missing role or someone else's owner id |
| | **enter the queue** (machine 9) | |
| 13 | `applyPriorRows`: the stored row is the writer's, for an owner update or delete | 403 |
| 14 | `adapter.write` commits the whole body in one transaction | 409 `missing-row`; the adapter's `classifyError` status (409 or 403); 409 on a SQLite constraint; 500 otherwise |
| 15 | fan-out of each sequenced batch | none: it runs after the commit |
| | **leave the queue** | |
| 16 | the ack lists only the batches the writer may read | 200 |

At step 11, an `anonRole` turns the anonymous write into a write as that role, and
gates 12–14 then judge it as anonymous.

A host `commit()` enters at step 13 with no viewer. It skips every gate before it and
the ownership check in step 13, but still reads prior rows, so the fan-out routes by
the stored owner and slice.

### 14. Row visibility per viewer

For one viewer and one row, the client holds the row or it doesn't. `opFor`
(`src/server/access.ts`) rewrites each committed op so that the client's holding
state follows the viewer's read access. It needs the row as it stood before the op,
which `applyPriorRows` stamps on: a delete's `value`, or an update's `previousValue`
on an owner-read collection.

```mermaid
stateDiagram-v2
    [*] --> NotHeld
    NotHeld --> Held: insert readable, or update newly readable, sent as insert
    Held --> Held: update still readable
    Held --> NotHeld: delete, or update no longer readable, sent as delete
    NotHeld --> NotHeld: anything unreadable, sends nothing
```

| Op | Viewer could read the prior row | Viewer can read the new row | Viewer gets |
| --- | --- | --- | --- |
| insert | – | yes | the insert |
| insert | – | no | nothing |
| update | yes | yes | the update |
| update | yes | no | a delete of the prior row |
| update | no | yes | an insert, with no `previousValue` |
| update | no prior row stamped | yes | the update |
| update | no, or no prior row | no | nothing |
| delete | yes | – | the delete |
| delete | no | – | nothing |

The same rule runs at all four read choke points: the snapshot, the `?since` delta,
the fan-out and the ack. The fan-out reaches the same answer by audience
(`audiencesOf`: the row's owner before and after) or per socket (`sendEach` over
`readersOf`).

A `'public'`, `'authed'` or held-role read answers for the whole batch and skips this
table.

### 15. Postgres connection

`PgAdapter` (`src/server/pg-adapter.ts`) caches one client. SQLite and D1 have no
connection state.

```mermaid
stateDiagram-v2
    [*] --> None
    None --> Connected: first use calls connect
    None --> None: connect throws
    Connected --> Connected: a transaction commits, or rolls back cleanly
    Connected --> None: ROLLBACK fails after a failed write or snapshot
```

- A constraint rejection rolls back and keeps the connection.
- There is no retry loop. The POST that hit the dead connection fails; the next call
  reconnects.
- One connection is enough because the queue (machine 9) runs one write at a time.
  Reads outside a write (`snapshot` in `connect`) also run inside the queue.

---

## Edges the machines leave open

These are the cases I found no transition for. Each states what the code does today.
`test/state-machine-edges.test.ts` asserts the behavior we want for edges 1, 2, 4 and 5.
Each of those tests is marked `it.fails`: it passes while the edge is open, and fails the
suite once the edge is closed. Edge 3 is pinned as passing in
`test/party-transport.test.ts`. The fixes are tracked in the v0.3 milestone.

1. **A cursor ahead of the room's head** (#83). If the room's `_oplog` restarts below a
   client's cursor (the DO's storage was wiped, or a D1 or Postgres database was
   restored), `replaySince` serves that cursor as an empty delta. Neither floor check
   compares `since` with `max`. The client keeps its old rows. Its `received` and its
   tracker marks never move down, so later seqs below the old cursor settle writes
   at once, and the next reconnect sends the old cursor again.
2. **A stale reconnect on a tail collection** (#79). A `snapshot: false` collection gets an
   empty `reset` frame on a stale-cursor reconnect. A public one is in `tailChannels`,
   so `SyncClient.apply` turns that frame into a non-reset and the collection keeps
   its rows, including rows the gap deleted. A non-public one truncates and loses the
   rows it tailed. The `tailChannels` rule was written for the reset case; it also
   runs on every stale reconnect. Neither outcome is a full picture, and the two
   kinds fail in opposite directions.
3. **AuthClosed has an exit** (#85). The README says a 1008 socket "is down for good".
   `reset()` calls `transport.reconnect()`, and PartySocket's `reconnect` redials
   after a 1008. This is the re-auth path, but the README doesn't document it as one. It
   is also the only exit: an app whose token merely expired has no way to redial and
   keep its cursor.
4. **A slice fold is sticky** (#86). Once machine 12 folds a channel to whole, the client
   never sends a whole-channel unsubscribe for it (it never subscribed whole). The
   socket gets that whole channel until it reconnects. This follows the "fail toward
   sending too much" rule, at a bandwidth cost.
5. **Re-register frames are not coalesced** (#87). Architecture §8a already names this: a
   client that re-registers in a loop queues full-table reads ahead of writes.
