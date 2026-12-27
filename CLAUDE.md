# PartyDB: Realtime Tanstack Collections with DB Persistence

PartyDB is an attempt to solve realtime Tanstack DB collections using Cloudflare Durable Objects.
There are many other implementations out there and many building blocks to work from, so we start
with our favourites and treat them as solid pillars for the rest of the architecture:

- [Tanstack DB](https://tanstack.com/db/latest/docs/overview) is where our "final product" is delivered: userspace receives DB Collections which our library wires up through the back-end, so the dev never has to build the collection's server actions, server's persistence API, or websocket fan-out for realtime echos.
- [Cloudflare Durable Objects](https://developers.cloudflare.com/durable-objects/) manage the Websockets that clients will subscribe to. Specifically, the [PartyKit](https://docs.partykit.io) ecosystem provides a PartyServer and PartySocket, which we extend to make our PartyDbServer.

The core promise we're trying to deliver for users (developers building local-first realtime-sync apps) is this: **the config you need to set up a Tanstack DB collection is already more than enough to set up the full round-trip and fan-out for an API and realtime sync**.

The core philosophy for how we design our human-facing (user-facing/dev-facing) APIs is this: **the Tanstack DB API is the only API you should need to know**. That means that a transaction you open up on the client should be sent to the server and run identically on the server with no new config.

## Repo layout

A pnpm workspace with one install at the root:

- `packages/party-db/` — the library, published to npm as `party-db`. Every `src/` and
  `test/` path in this file is relative to it.
- `apps/` — the four example apps and the homepage (`apps/site/`). Each depends on
  `party-db` through `workspace:*` and imports it by its package name.

The apps resolve party-db two ways. `vite dev` and `wrangler dev` (`pnpm dev`) turn on
the `party-db:source` export condition and load the library's TypeScript source.
Every build, typecheck and browser test uses the package's `exports` as npm users get
them: `dist/` and its `.d.ts` files. So build the library (`pnpm build` at the root)
before typechecking or building an app.

## Architecture: one write, end to end

Every seam a write crosses, in order. Grep the named symbol to land in the right file.

1. `db.todos.insert()` applies optimistically in TanStack DB, which calls the collection's
   `onInsert`. That handler is **`persist`** — `src/client/collection.ts`.
2. `persist` groups the transaction's mutations by channel into `WriteBatch[]`, then POSTs
   them through the transport — **`partyTransport`**, `src/client/party-db.ts`.
3. The **lobby** gate runs in the Worker, before the Durable Object wakes — **`authHooks`**,
   `src/server/auth.ts`. One `authorize(req, ctx)` gates both doors: the WS connect and the POST.
4. **`PartyDbCore.handleWrite`** validates the body and resolves the writer's identity through
   the `auth` hook, then hands the batches to `commit` — `src/server/core.ts`. `PartyDbServer`
   is the thin subclass that forwards `onRequest` to it; a host that can't subclass holds the
   core itself (`docs/architecture.md` §15).
5. **`PartyDbCore.commit`** serializes the write → seq → broadcast section. Host code running
   in the DO calls it directly for a row the server itself authors (`docs/architecture.md` §14).
6. One **`PersistenceAdapter.write()`** commits the whole POST body in one transaction and returns
   each batch's resolved rows plus its `seq` — `src/server/persistence.ts`. `commit` broadcasts each
   `SequencedBatch` on the socket inline, after the commit and before `onRequest` answers the POST
   with a `WriteAck`.
7. **`SyncClient.waitForSeq`** resolves once that `seq` arrives back down the stream, so the
   optimistic overlay drops onto the synced row without a flicker.

The read path is the same pipe backwards, one **scope** at a time: a whole channel, or one
slice of it. Each scope has its own cursor (`ChannelScopes`) and loads with one
`{ subscribe, slice?, since?, ref }`. The room answers with the `_oplog` delta after `since` and a
`ready` marker; with no cursor, or one older than retention, it sends a snapshot marked
`reset: true` instead (§8). A cursor from another life of the log gets one too (§8b). Unsliced channels put their subscribes in the connect URL, and
`PartyDbCore.connect` answers them. A collection that registers a SECOND time (TanStack GC
dropped the first one) sends its subscribe on the socket — `PartyDbCore.handleMessage`, §8a. So
does a `sliceBy` collection, whose live queries' `where` name the slices, and the room routes
each write to that slice's watchers (§18). A connect with no subscribes in its URL, from a
custom transport, gets every unsliced channel from its one `?since`.

Vocabulary, used exactly this way everywhere:

- **channel** — the collection name, which is also your table name. One socket multiplexes N channels.
- **seq** — the authority's own commit-log position (the `_oplog` rowid, or a Postgres `BIGSERIAL`).
  Typed `Cursor = number | string`. We compare it for equality and order; we never do arithmetic on it.
- **mode** — the four persistence modes, in order of increasing control: blob (0), DO-embedded
  SQLite (1), D1 (2), Postgres (3). See `docs/architecture.md` §1.
- **resolved row** — what the database actually committed, read back through `RETURNING`. This is
  what fans out, never the row the client sent.

### Invariants worth not breaking

- **We never create or migrate your tables.** `_oplog` is the only table party-db owns.
- **Every value is bound; every identifier comes from the schema allowlist** (`assertIdent` in
  `src/server/columns.ts`), never from a payload's keys.
- **Access policies are enforced at four choke points** (`docs/architecture.md` §17): the
  write gate, the snapshot, the `?since` delta, and the fan-out. A public collection keeps
  the one-serialization broadcast. Host `commit()` skips the write gate, never the read filter.
- **A column the schema does not list never leaves the room, nor does a `serverOnly` one.**
  `declaredOnly` (`src/server/access.ts`) filters everything the core sends, `_oplog`
  entries from an older schema included. A client insert or update that names a
  `serverOnly` column is a 400 (`docs/architecture.md` §5).
- **An owner write reads the row as it stood BEFORE it, and routes by both owners.** The
  post-image alone cannot say a row left someone's reach, and the `_oplog` stores the
  post-image — so a row changing hands would strand on the old owner's client through every
  reconnect. `needsPriorRow` gates that read on the READ policy as well as the write policy
  (`docs/architecture.md` §17 → "A row that changes hands").
- **An update writes only the columns it changed, and must hit a row.** `toEvent` sends
  `mutation.changes` + the key; a zero-row UPDATE is a `MissedUpdateError` → 409
  `code: 'missing-row'`, never a phantom op in the `_oplog` (`docs/architecture.md` §16).
- **A slice column never changes, and a slice fails toward sending too much.** An update
  carrying the `sliceBy` column is a 400. A socket whose saved subscriptions are missing gets
  every sliced channel whole, and the client drops rows for slices it didn't ask for. Missing
  a row is the bug; an extra row is bandwidth (`docs/architecture.md` §18).
- **A scope's cursor is a lower bound, and moves only once the room has answered it.** A
  socket gets the fan-out before its subscribes are answered. While a scope catches up from
  its cursor, a live op for it is left out, because the reply carries it again; counting its
  seq would hide the older ops the scope is missing. Every apply is an upsert
  (`docs/architecture.md` §8).
- **`_oplog` seq 0 is the room's epoch, not an entry.** A cursor or an acked seq means
  something only within one epoch, so a client that meets a new one forgets both. Any new
  statement on the `_oplog` must leave that row out (`docs/architecture.md` §8b).
- **Anonymous writes fail closed.** If `auth` is set and the POST resolves no identity, the server
  rejects it 401 unless the subclass names an `anonRole`.
- **The wire is mode-invariant.** A client cannot tell which mode its room runs. Changing mode is a
  server-only migration.

### Three kinds of contract — two of them bind

Three different things get called "the contract" in review. Keep them apart:

- **The userspace contract** — everything app code touches: the exported API (`createPartyDb`,
  `partyTransport`, `PartyDbServer`, `PartyDbCore` and its options), the TanStack DB behavior,
  and the app's own tables. Preserve it, or flag the break loudly.
- **Lockstep internals** — everything where party-db owns both ends and one package version ships
  them together: the wire frames, the query markers, the seams between our own client pieces.
  Change these freely when both halves change in the same commit. Do not add compatibility shims,
  protocol version fields, or migration paths for them — there is no independently-versioned party
  to protect. The one real skew, a stale browser tab running the old client against a redeployed
  room, is accepted pre-1.0: the tab reloads.
- **Durable state** — the `_oplog`, and the shape of the ops stored in it. It is neither of the
  above: we own it, so it is not userspace, but it outlives the deploy, so lockstep does not cover
  it. Lockstep's premise is that there is no independently-versioned party to protect. Here there
  is one — a later version of us. An entry written today is replayed by whatever ships next, so
  changing what goes into `ops` costs a read-side fallback until retention ages the old entries
  out. That is not a migration path, it is reading your own old data. Before you change a stored
  op's shape, ask what the next version will see.

When an issue or plan says "no wire changes", read it as "no userspace-visible changes" unless it
says otherwise. The `?proto=party-db` marker (PR #44) is the model: a wire addition, invisible to
userspace, shipped without ceremony.

## Documentation map

| Read this | For |
| --- | --- |
| `README.md` | the user-facing pitch, both setup snippets, and a per-file table of `src/` |
| `apps/site/` | the homepage: a static page with a simulated demo, deployed as its own Worker |
| `docs/deploying.md` | how each app and the homepage deploy, and when a push to `main` builds them |
| `docs/architecture.md` | the decision record — 14 settled decisions, each with its why, plus the roadmap |
| `docs/state-machines.md` | the 15 implicit state machines, client and server: states, transitions, where each one's state lives |
| `docs/unspecified.md` | open questions and modes we describe but have not built |
| `docs/postgres-todo.md` | the v2 plan: WAL tailing, RPCs, identity-aware reads |
| `docs/collection-types.md` | TanStack DB's other collection types, and our read-side capabilities |
| `docs/cookbooks/` | 9 worked recipes; ✅ = works today, 🚧 = the seam exists but the use is proposed |
| `docs/rejected.md` | findings the maintainer already considered and rejected |
| [GitHub issues](https://github.com/mhsnook/party-db/issues) | open work — there is no plan queue in the repo |

Before proposing something, check `docs/rejected.md`. It records decisions the maintainer
already made, so nobody re-audits them.

## Types to read first

Four files hold the whole contract. Read them before changing anything under `src/`.

- **`src/protocol.ts`** — the wire, and it is deliberately tiny: `WriteEvent` (= TanStack's
  `Omit<ChangeMessage, 'key'>`), `WriteBatch`, `SequencedBatch`, `Cursor`, `WriteAck`, `WriteReject`,
  and `SubscribeFrame` / `UnsubscribeFrame` — the frames a client sends UP the socket
  (`docs/architecture.md` §8a, §18).
- **`src/schema.ts`** — `PartyCollection<T>` = `{ name, key, schema?, ownerColumn?, access?, sliceBy?, serverOnly?, snapshot? }` (`access` takes a policy or an `AccessGrant` per verb), the one
  collection interface both sides import, plus `definePartyCollection` for inference, `accessFor` (the one place the `access` shorthands resolve) and `readsPublic`, which a client reset keeps. `ownerColumn`
  is typed `UidColumn<T>` — a string or number column, since a `SERIAL` user id is as common as a
  uuid. Owners compare as text (`idOf`), so `user_id` 1 matches the `sub` claim "1".
- **`src/server/persistence.ts`** — `PersistenceAdapter` (the storage seam), `WriteIdentity`,
  `WriteRejection`.
- **`src/client/sync-client.ts`** — `Transport` (the two-method down/up seam) and `SyncClientOptions`.

## Functions worth grepping for

**Client**

- `createPartyDb(transport, configs)` / `partyTransport({host, room, token})` — `src/client/party-db.ts`
- `makePersist(client, channelOf)` / `wireCollections(client, configs)` / `toEvent(mutation)` — `src/client/collection.ts`
- `applyBatch(sink, batch)` — `src/client/apply.ts`, the only place a batch reaches a collection
- `ChannelScopes.take` / `.applied` / `.advance` / `.dial` / `.acquire` — `src/client/scopes.ts`, a channel's subscriptions and their cursors (`docs/state-machines.md` 5)
- `SyncClient.declare` / `.dialSubscribes` / `.dialSince` — `src/client/sync-client.ts`, what a connect asks for
- `SyncClient.reset` / `.onReset` — `src/client/sync-client.ts`, starting over under a new identity (`docs/architecture.md` §17)
- `SeqTracker.observe` / `.waitFor` / `.rejectAll` / `.reset` — `src/client/seq-tracker.ts`, settlement with no transport attached
- `PendingWrites.track` / `.whenIdle` — `src/client/pending-writes.ts`, the POSTs not answered yet (`docs/architecture.md` §7a)
- `claimKeepalive(body)` — `src/client/keepalive.ts`, which POSTs may outlive the page
- `sliceTargets(where, column)` — `src/client/slices.ts`, which slices a live query wants; `SyncClient.registerSliced` subscribes to them
- `WriteError` / `TransportError` / `AuthError` / `ClosedError` / `DroppedError` / `toWriteReject` — `src/client/errors.ts`

**Server**

- `PartyDbServer.onRequest` / `.commit` / `.onConnect` / `.onMessage` / `.onStart` / `.createAdapter` / `.reconnectUser` — `src/server/party-db-server.ts`, the thin subclass
- `PartyDbCore.init` / `.connect` / `.handleMessage` / `.answer` / `.handleWrite` / `.commit` / `.serialize` / `isPartyDbRequest` — `src/server/core.ts`, the composable core for a host that can't subclass (`docs/architecture.md` §15)
- `authHooks(authorize)` / `bearer(req)` / `getTokenFromRequest(req)` — `src/server/auth.ts`
- `buildPlans` / `structuredStmt` / `blobStmt` / `resolveStructured` / `resolvedOpJsonExpr` / `oplogInsertStmt` / `toPg` — `src/server/statements.ts`
- `assertIdent` / `columnsOf` / `encode` / `decodeRow` / `pgEncode` / `pgDecodeRow` — `src/server/columns.ts`
- `SqliteAdapter` / `D1Adapter` / `PgAdapter` — each implements `init` / `write` / `snapshot` / `replaySince`;
  `PgAdapter` adds `classifyError` and `verifyAnonRole`
- `SliceRoutes` / `PartyDbConnection` / `PartyDbCore.disconnect` — `src/server/slices.ts`, routing a sliced write to its watchers
- `policiesOf` / `checkServerOnly` / `declaredOnly` / `gateWrite` / `needsPriorRow` / `applyPriorRows` / `opFor` / `visibleTo` / `audiencesOf` / `readersOf` / `viewerOf` / `viewerTags` / `viewerFromTags` / `assertConnectionId` / `rolesNamed` — `src/server/access.ts`, the access policies and role grants
  (`opFor` is the one op-level read filter; the snapshot, the delta, the fan-out and the ack all go through it)

## Commands

| Command | Runs |
| --- | --- |
| `pnpm test` | fast node unit suite (`test/*.test.ts`) — no external service |
| `pnpm test:integration` | the real DO, SQLite, and WebSocket path inside workerd (`test/integration/`) |
| `pnpm test:pg` | Postgres driver lane (`test/pg/`) — skips unless `PG_URL` is set |
| `APP=<app> pnpm test:e2e` | that app's own browser tests (`apps/<app>/e2e/`): builds party-db and the app, serves both with `wrangler dev`, drives Chromium |
| `pnpm typecheck` | the library's three tsconfigs (client, server, integration), then the apps' e2e tests |
| `pnpm build` | the library's client and server builds into `packages/party-db/dist/` |
| `cd apps/<app> && pnpm typecheck` | one app's two halves: browser tsconfig + workers tsconfig (needs the library built) |
| `cd apps/<app> && pnpm build` | that app's site (vite) — run before `build:worker`, which needs `dist/` |
| `cd apps/<app> && pnpm build:worker` | bundles that app's worker exactly as a deploy would, without deploying |
| `cd apps/<app> && pnpm dev` | that app on library source: Vite on :5173, the worker on :8787 |

`apps/site/` is the homepage. Its demo simulates a room in the browser, so it never runs
party-db and is not a library check: if `site` fails in CI, the site is broken, not the
library. Its code samples are real files (`apps/site/src/snippets/`) typechecked against
party-db, so a sample that drifts from the API fails the site's `pnpm typecheck`.

There is no lint gate yet (#75). The `test:pg` lane and `test/integration/pg-connect.test.ts`
need a real Postgres at `PG_URL`; without it they skip, so `pnpm test` stays green with no Docker.
The README's Testing section has the `docker run` line CI uses.

**The examples are the userspace gate.** Nothing in `test/` sits outside the public surface,
so the four example apps are the only thing that compiles party-db the way an app does —
importing the built package by name, through its `exports`. CI typechecks, builds AND runs
all four (the `examples` job, which also runs `apps/site/`);
v0.0.2 shipped a broken `example-react-polyglot` because it did neither. Typecheck catches
the source; the two builds catch what tsc never reads — `vite.config.ts`, `wrangler.jsonc`,
and how a dependency resolves for the browser and for the workers runtime. One rule when
you touch them: keep every example inside the library's declared `peerDependencies`;
pnpm warns at install when one falls outside. An example pinned outside that range is an example
built against a party-db nobody can install.

## Writing style for Humans

Applies to every string a human reads: chat, commit messages, PR bodies, code
comments, UI copy, errors, docs.

- **One word per meaning.** One action, one verb, everywhere — button, toast, error, docs, commit message.
- **Say which one you mean.** "The Vite build", not "the build" — even when there's only one build.
- **Active voice, simple tense, one claim per sentence.** Under ~25 words. Lists for 3+ steps.
- **Condition before consequence.** "If the deck is empty, the button stays disabled."
- **Name the specific thing.** "Deck saved" beats "Success"; "Keep editing" beats "OK". Cut "please", "simply", "just".
- **Match the channel.** A commit says why. A code comment says only what a cold maintainer needs. UI copy uses the user's words, never the codebase's.
- **No hype, no flattery, no dunking.** State the observation and stop.
- **Hedge honestly.** Say when you don't know. Mark estimates "≈". Report failures with the output.
- **State the options and recommend one** when the decision is mine. Don't settle it silently.
