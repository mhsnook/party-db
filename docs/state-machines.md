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
| 3 | [Channel registration](#3-channel-registration) | client | `sinks`, `scopes`, `pending`, `slicedChannels` | no |
| 4 | [Collection status](#4-collection-status) | client | TanStack DB's `CollectionStatus` | yes, TanStack's |
| 5 | [Scope](#5-scope) | client | `ChannelScopes.scopes`, `.released`, `.retired` | no |
| 6 | [Settlement waiter](#6-settlement-waiter) | client | `SeqTracker`, `ChannelScopes.owed` | no |
| 7 | [A write, client side](#7-a-write-client-side) | client | TanStack's `TransactionState`, plus `persist` | half |
| 8 | [Room boot](#8-room-boot) | server | `PartyDbCore.init`, `PartyDbServer.onStart` | no |
| 9 | [The serialize queue](#9-the-serialize-queue) | server | `PartyDbCore.queue` | no |
| 10 | [A socket, server side](#10-a-socket-server-side) | server | partyserver connection, its tags and `state` | no |
| 11 | [A cursor and the `_oplog` window](#11-a-cursor-and-the-_oplog-window) | server | `_oplog` rows, each subscribe's `since` | no |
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
| live | none | the fan-out | appends the ops, unless their scope is catching up from its cursor (machine 5) |
| delta | `ref` | a subscribe with a usable `since` | appends the ops |
| marker | `ref`, `ready`, no ops | the end of that delta | marks the collection ready; the scope is caught up |
| snapshot | `ref`, `reset`, `ready` | a subscribe with no usable `since` | truncates the channel, appends, marks ready; the scope is caught up |
| slice delta, marker or snapshot | the same, plus `slice` | the same, for one slice | the same, but a snapshot deletes only that slice's rows |
| tail marker | `ref`, `reset`, `ready`, no ops | the snapshot of a `snapshot: false` collection | truncates, marks ready |

`ref` is the number the client put on the subscribe. It tells a reply from the fan-out,
and this reply from the reply to an earlier ask. A connect that carries no subscribes is
answered with the same frames, for every unsliced channel, without `ref` and without a
marker.

The read filter (`visibleTo`) never drops a `reset` or `ready` frame. It empties the
ops instead, so a load that waits on the frame still settles.

The client sends two frames up: `{ subscribe, slice?, since?, ref? }` and
`{ unsubscribe, slice? }`. Its first subscribes, one per unsliced channel, ride in the
connect URL instead (`?subscribe=`). Every write goes up as a POST.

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

- **Every dial** runs the `query` function again: `?proto=party-db`, `?subscribe=` with
  one subscribe per unsliced channel, each from its own cursor, and `?token=`. It sends
  `?since=` instead when the subscribes are too long (machine 3).
- **On close**, the close listeners run first, then the auth listeners. A 4001
  (`CLOSE_IDENTITY_CHANGED`) restarts the SyncClient inside this handler (machine 2),
  so the redial that follows already leaves the old identity's cursors out.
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
2. Rejects every settlement waiter with `DroppedError` and forgets every mark.
3. Empties and detaches every non-public channel, with its `pending` frames and its
   scopes' cursors (machine 3). A sliced channel gets a delete per row instead of a
   truncate, and its `ChannelScopes` retires (machine 5).
4. Calls the `onReset` listeners. `createPartyDb`'s listener runs `renew`, which puts a
   fresh TanStack collection in each emptied `db` slot and retires the old one.

Errors from step 3 and step 4 are collected and thrown together after the last step,
so one bad listener does not stop the others.

**Leaving Restarting.** `reset()` calls `transport.reconnect()` in a `finally`, even
when a listener threw. A 4001 needs no call: PartySocket redials on its own.

**While Gated**, `route` ignores every down frame and `sendFrame` drops every up
frame. The old socket may still deliver frames that belong to the old identity.

**On every open**, Gated or Live, every slice asks again from its cursor (machine 5),
because a new socket holds no subscriptions. An unsliced channel's answer is already on
the way, unless its collection started over after the dial read its cursor, or the dial
read nothing from this client. Then it asks too. `dialed` records what the dial read.

Guards:

- `reset()` throws `ClosedError` when Closed.
- `reset()` throws when the transport has no `reconnect`.
- `reset()` throws when called from an `onReset` listener (`restarting` is true).
- `send()` and `waitForSeq()` reject with `ClosedError` when Closed.

### 3. Channel registration

Per channel, in `SyncClient`. This machine says where a channel's rows go; machine 5 says
which rows they are. An unsliced channel and a sliced one follow different machines.

**Unsliced channel.** `wireCollections` declares it, so it loads before its collection
starts syncing.

```mermaid
stateDiagram-v2
    [*] --> Declared: declare, wants the whole channel
    Declared --> Registered: register, applies pending
    Registered --> TornDown: TanStack cleanup
    Registered --> TornDown: SyncClient reset, non-public
    TornDown --> Registered: register, wants the whole channel again
    Declared --> Declared: SyncClient reset, non-public, starts over
```

| State | Lives in | A down frame its scope takes |
| --- | --- | --- |
| Declared | `scopes` | buffers in `pending`; a `reset` frame empties `pending` first |
| Registered | `scopes` and `sinks` | applies |
| TornDown | `scopes`, with no scope in it | is dropped |

- **Stale cleanup.** TanStack can call an old sink's cleanup after the channel
  registered again. The cleanup checks `sinks.get(channel) === sink` and does nothing
  for an old sink.
- **A register over a live sink** starts the scope over, since the new collection is
  empty.
- **A public channel survives a reset**, in whichever state it is. It keeps its rows and
  its cursor, and the redial replays what it missed.
- **A dial with `?since=`** gets every unsliced channel, after that one seq: the lowest
  cursor any wanted channel holds, or none while one of them holds no cursor. An app's own
  transport dials this way, and so does `partyTransport` when the subscribes are longer
  than `MAX_SUBSCRIBES_LENGTH`. The replay has no `ref` and no marker, so no scope waits
  for it (`stopAsking`). Every cursor drops to that seq first (`rewind`): the replay sends
  older ops again, and a drop partway through must not leave a newer cursor over them.
- **Without `sendFrame`**, TornDown keeps the scope and buffers in `pending`, because
  nothing can ask later. A collection that registers again stays `loading` until a
  reconnect reloads it (architecture §8a).
- **A frame for a channel nobody declared** is dropped if the transport has `sendFrame`,
  `isOpen` and `onOpen`, since a later register can ask for it. Otherwise it buffers.
- `close()` clears everything.

**Sliced channel.** `declareSliced` runs at wiring time, so the channel is Declared
before any frame arrives.

```mermaid
stateDiagram-v2
    [*] --> Declared
    Declared --> Live: registerSliced, marks ready at once
    Live --> Declared: TanStack cleanup, unsubscribes every slice
    Live --> Declared: SyncClient reset, retires its slices
```

A sliced channel never enters `pending`. While Declared, its frames are dropped. Its rows
arrive only through the slices its live queries want (machine 5).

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
- **A restarted sync** is a second `register`: machine 3's TornDown → Registered.
- **`ready` never returns to `loading`.** This is why a reset replaces each collection
  instead of emptying it in place: the fresh collection gives the app a real loading
  state.
- party-db never moves a collection to `error`.

### 5. Scope

A scope is what one subscribe covers: a whole channel, or one slice of it.
`ChannelScopes` (`src/client/scopes.ts`), one per channel, holds them by
`subscriptionKey`: `*` for the whole channel, `=<id>` for a slice. An unsliced channel has
one scope, `*`. Every scope runs the same machine.

```mermaid
stateDiagram-v2
    [*] --> Absent
    Absent --> Waiting: wanted, and a socket is open, sends subscribe
    Absent --> Offline: wanted, and no socket is open
    Offline --> Waiting: socket dialed or opened, subscribes from the cursor
    Waiting --> Current: ready frame with this ref
    Waiting --> Offline: socket closed
    Waiting --> Waiting: asked again, a new ref
    Current --> Offline: socket closed
    Current --> Absent: unwanted
    Waiting --> Absent: unwanted
    Offline --> Absent: unwanted
```

| State | `ask` | A live op for this scope | The scope's cursor |
| --- | --- | --- | --- |
| Waiting, no cursor | the `ref` it waits on | applies: the snapshot replaces it | none, until the snapshot |
| Waiting, with a cursor | the `ref` it waits on | is left out: the reply carries it | rises with each frame of the reply |
| Current | none | applies | rises with every frame, for any channel |
| Offline | none, or a dead `ref` | cannot arrive | stays |

Offline is not stored. No frame arrives between a close and the next open, and every open
asks for every scope again, so nothing reads the difference.

- **The cursor is a lower bound.** Every op for the scope up to it has been applied, or
  waits in `pending`. A scope has no cursor until its first snapshot.
- **Why a scope with a cursor leaves live ops out** (`catchingUp`). A socket is in the room's audience before its
  subscribe is answered. An op from the fan-out can therefore arrive ahead of older ones
  the scope is missing. Counting it would lose those on the next drop, and applying it
  would let the replay put the older row back. A scope with no cursor waits for a snapshot,
  which has neither problem. On a sliced channel a row can belong to two scopes, the whole
  channel and its slice. It is left out while one of them catches up, unless the other has
  been answered.
- **Why Current rises with any channel's frame.** Frames arrive in seq order, so a frame
  at seq 90 proves that nothing at or below 90 is still to come. Without this, a quiet
  channel's cursor would age out of the `_oplog` and the channel would reload. A `reset`
  frame raises only its own scope: a room that pushes every channel at connect sends one
  per channel, all at one seq, and a drop can land between them.
- **On the marker**, the cursor rises to the highest seq the client has applied, because
  the reply was read after every frame before it was sent.
- **A frame with another `ref`** answers an ask this scope has replaced, and is dropped
  whole.
- **A snapshot with no `ref`** is a room pushing at connect. It ends the wait, and the
  later reply to the ask is then dropped.

A slice scope is also counted, and its loads have waiters:

- **Wanted** means `refs` ≥ 1: `loadSubset` adds one per live query, `unloadSubset` takes
  it away. At 0 the scope goes one microtask later, unless a query wants it again. TanStack
  reloads every subset after a truncate as an unload/load pair, and that pair must not
  cost a round trip.
- **On Absent**, its cursor moves to `released`, because its rows stay in the collection.
  Wanting the slice again subscribes from there. Its waiters resolve, and the unsubscribe
  goes up.
- **Its first ready frame** resolves the waiters once TanStack's commit receipt resolves,
  which is when the rows are visible. A rejected receipt rejects them.
- **A whole-channel `reset` frame** clears `released`: the rows those cursors pointed at
  are gone.
- **Scopes can overlap**, when one query wants the whole channel and another a slice of
  it. A live op applies if either scope is Current. An op in a delta is left out if the
  other scope's cursor is already at or past its seq.

The whole `ChannelScopes` of a sliced channel has two exits:

- **`dispose()`**, on TanStack cleanup, resolves every waiter, sends an unsubscribe
  per scope, and forgets every cursor.
- **`dispose(error)`**, on a SyncClient reset or close, rejects every waiter with that
  error and sends nothing. The instance is then retired: every later `acquire` rejects
  with the same error, so a query still built on the old collection cannot subscribe
  on the next socket.

### 6. Settlement waiter

`SeqTracker` (`src/client/seq-tracker.ts`). One machine per `waitForSeq` call:

```mermaid
stateDiagram-v2
    [*] --> Settled: channel mark already at or past seq
    [*] --> Pending
    Pending --> Settled: observe raises the channel mark to seq
    Pending --> Outdated: the room enters another epoch
    Outdated --> Settled: the channel's next frame
    Outdated --> TimedOut: settleTimeoutMs elapses
    Outdated --> Rejected: rejectAll on close, or reset
    Pending --> TimedOut: settleTimeoutMs elapses
    Pending --> Rejected: rejectAll on close, or reset
    Settled --> [*]
    TimedOut --> [*]
    Rejected --> [*]
```

The default timeout is 30 s; `Infinity` disables it. A close rejects with
`ClosedError`; a reset rejects with `DroppedError`.

**The marks are not the cursors.** A scope's cursor says what to ask for next. A channel's
mark says which writes have reached the screen, and only a frame of that channel raises
it. Within one epoch both only move up, and neither moves while machine 2 is Gated.

**A log that started over forgets both** (`SeqTracker.restarts`, `ChannelScopes.restart`).
The sign is a frame that names a new epoch, or a snapshot from before a seq the client has
seen (architecture §8b). Each scope with no `ask` then asks again. A waiter compares its seq with the marks
only when both are from the same epoch. A write can be acknowledged by the restarted room
before the socket has caught up; it waits for the new epoch, then settles as usual.

`ChannelScopes` holds a mark back while a live op waits on a scope's reply (`withheld`).
The op's row is not on screen yet, so settling its write would flicker. `owed` keeps the
highest seq seen until every such scope is answered or gone. A reply nobody waits on now
still raises the mark, for the write whose slice was let go.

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
- **Connecting** runs `core.connect` in the queue. It answers the subscribes in the URL
  (machine 11), or sends every unsliced channel when there are none, then records the socket in the slice index with no
  subscriptions.
- **What survives Hibernated:** the tags (the viewer) and `conn.state` (the slice
  subscriptions). The in-memory slice index does not. The first lookup after the wake
  rebuilds it (machine 12).
- **On Closed**, `onClose` calls `core.disconnect(id)`. A send that throws during a
  sliced fan-out removes the socket from the index too.

### 11. A cursor and the `_oplog` window

The `_oplog` is durable state (CLAUDE.md, "Three kinds of contract"). Its rows form a
window `[min, max]`. Each write transaction appends one row per batch, then compacts:
`DELETE FROM _oplog WHERE seq <= MAX(seq) - retention`. The default retention is
10,000 rows; 0 keeps every row. The row at seq 0 holds the epoch (architecture §8b) and is
outside the window: no compaction, floor check or replay reads it as an entry. SQLite and D1 seqs are contiguous (`AUTOINCREMENT`);
Postgres seqs have gaps (`BIGSERIAL` burns numbers on rollback), and nothing depends on
contiguity.

Every subscribe is classified by its `since`, whether it came in the connect URL or up the
socket (`PartyDbCore.answer`, `seqOf`, `replaySince`):

```mermaid
stateDiagram-v2
    [*] --> Parse: since
    Parse --> Snapshot: missing, holds no whole seq, or names another epoch
    Parse --> WindowCheck: a seq with this epoch, or with none
    WindowCheck --> Snapshot: since plus 1 is below min, or since is above max
    WindowCheck --> Delta: otherwise
    Snapshot --> [*]: reset and ready
    Delta --> [*]: oplog rows after since, possibly none, then a ready marker
```

The subscribes of one connect share their reads: one `replaySince` from the lowest cursor
the window still covers, found by halving when the lowest is too old, and one
`snapshot()` when every unsliced channel needs its rows.

A connect with no readable `?subscribe=` classifies its one `?since=` the same way, for
every unsliced channel at once. Its delta has no marker. It doesn't need one: that client
holds a cursor only after every channel's snapshot, and a snapshot is marked `ready`.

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
`test/state-machine-edges.test.ts` asserts the behavior we want for edges 4 and 5.
Each of those tests is marked `it.fails`: it passes while the edge is open, and fails the
suite once the edge is closed. Edge 3 is pinned as passing in
`test/party-transport.test.ts`. The fixes are tracked in the v0.3 milestone.

1. **Closed (#83).** A room whose `_oplog` restarted below a client's cursor served that
   cursor as a delta, so the client kept rows that no longer existed. Its log now has an
   epoch, and a cursor from another one gets a snapshot (architecture §8b). One case needs
   a step from the operator: a restored backup brings its old epoch back.
2. **Closed (#79).** A `snapshot: false` collection kept rows its gap had deleted, and
   missed rows written while a reset redialed. It now asks from its own cursor like every
   scope, and empties when the room no longer holds that cursor.
3. **AuthClosed has an exit** (#85). The README says a 1008 socket "is down for good".
   `reset()` calls `transport.reconnect()`, and PartySocket's `reconnect` redials
   after a 1008. This is the re-auth path, but the README doesn't document it as one. It
   is also the only exit: an app whose token merely expired has no way to redial and
   keep its cursor.
4. **A slice fold is sticky** (#86). Once machine 12 folds a channel to whole, the client
   never sends a whole-channel unsubscribe for it (it never subscribed whole). The
   socket gets that whole channel until it reconnects. This follows the "fail toward
   sending too much" rule, at a bandwidth cost. One case sends too little: if the socket
   also held a whole-channel subscription when the slices folded, letting go of that one
   removes the fold too, and the slices still watched stop arriving. Two clients on one
   transport share a subscription list, so one letting go of a slice stops it for both.
5. **Re-register frames are not coalesced** (#87). Architecture §8a already names this: a
   client that re-registers in a loop queues full-table reads ahead of writes.
