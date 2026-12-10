// The core functionality of a party-db room: the adapter seam, the write queue,
// `connect` (the `?since` replay), `handleWrite` (the POST path), and `commit`.
//
// `PartyDbServer` is a thin subclass over this core, and the common case. The
// core exists for the host that cannot subclass — one that already extends
// another partyserver `Server` (an agents-SDK `AIChatAgent`, say). Such a host
// constructs the core in its `onStart`, calls `init()`, and forwards its
// `onConnect` / `onRequest` events, routing party-db traffic with
// `isPartyDbRequest`. Worked example: README §"A Server that can't subclass
// holds the core instead". Tested copy: `Composed` in
// `test/integration/worker.ts`. Design record: docs/architecture.md §15.

import {
  isUpFrame,
  isWritableOp,
  parseFrame,
  PROTO_PARAM,
  PROTO_VALUE,
  idOf,
  subscriptionKey,
  type SequencedBatch,
  type SubscribeFrame,
  type WriteAck,
  type WriteBatch,
  type WriteReject,
} from '../protocol.ts'
import type { PartyCollection } from '../schema.ts'
import { MissedUpdateError, type PersistenceAdapter, type WriteIdentity } from './persistence.ts'
import {
  accessOf,
  AccessDenied,
  ANONYMOUS,
  applyPriorRows,
  audiencesOf,
  checkAccess,
  gateWrite,
  LOAD_FAILED,
  MAX_ROLE_TAGS,
  readersOf,
  readFilter,
  rolesNamed,
  storedKeysNeeded,
  viewerOf,
  visibleTo,
  type Audience,
  type CollectionAccess,
  type Viewer,
} from './access.ts'
import { SliceRoutes, type PartyDbConnection } from './slices.ts'
import type { Statement } from './statements.ts'
import { drain } from './drain.ts'

// The write-identity hook: resolve the writer's verified identity from a POST.
// Full semantics on `PartyDbServer.auth`, which is this same hook as a field.
export type AuthHook = (req: Request) => WriteIdentity | null | Promise<WriteIdentity | null>

// Build what an expression read rule receives as its viewer (cookbook 6): the
// user, plus whatever the rule reads about them, such as a friends list. Called
// once per user and cached; `refreshViewer` rebuilds it. `roles` holds only the
// roles some read grant in the room names, because those are all a socket keeps.
export type LoadViewer = (who: { uid: string | null; roles: readonly string[] }) => unknown

// True when a request (or an already-parsed URL) is party-db traffic: the client
// marks every connect and write POST with `?proto=party-db`. A host that serves
// other traffic on the same room routes with this — tag marked connects in
// `getConnectionTags`, hand marked POSTs to `handleWrite`. A `PartyDbServer`
// room serves only party-db traffic and never checks it.
export function isPartyDbRequest(source: Request | URL): boolean {
  const url = source instanceof URL ? source : new URL(source.url)
  return url.searchParams.get(PROTO_PARAM) === PROTO_VALUE
}

export interface PartyDbCoreOptions {
  // the same declaration a `PartyDbServer` subclass makes: name, key, shared schema.
  collections: PartyCollection<any>[]
  // the storage target, built by the host over its own storage (its DO's SQLite,
  // a D1 binding, a Postgres connection). The core calls `init()` on it in `init`.
  adapter: PersistenceAdapter
  // fan one committed frame out to the sockets allowed to read it. `audience` is
  // `'all'` for a public collection (every party-db subscriber, the one-
  // serialization fast path), `'authed'` for every socket with a signed-in user,
  // `{ uid }` for that user's sockets, or `{ role }` for the sockets of every user
  // holding that role. The host owns the sockets, so it decides
  // which connections those are: pin each socket's user at connect
  // (`resolveViewer` + `viewerTags`) and look them up by `audienceTag(audience)`,
  // as `PartyDbServer` does. The core calls this inline inside the serialized
  // commit section, so send order equals seq order as long as the callback sends
  // synchronously (a plain `conn.send` loop does).
  broadcast: (message: string, audience: Audience) => void
  // read once per write: return the CURRENT identity hook, or undefined when
  // writes are anonymous. A getter rather than the hook itself so presence stays
  // live — whether a hook exists at write time decides fail-closed handling (no
  // hook ⇒ anonymous writes pass; hook ⇒ they are rejected 401 unless `anonRole`
  // names the role they run as). Hook semantics: `PartyDbServer.auth`.
  auth?: () => AuthHook | undefined
  // the anonymous-write latch — see `PartyDbServer.anonRole`. Postgres only.
  // Fixed at construction on purpose, unlike `auth`: `init()` probes the role
  // once at boot (`verifyAnonRole`), and a later value would skip that probe.
  anonRole?: string
  // reject a write body over this many bytes (413). 0 disables. Default 1 MiB.
  maxWriteBytes?: number
  // reject a write carrying more ops than this across all batches (413). 0
  // disables. Default 1000.
  maxWriteOps?: number
  // every party-db connection the host holds, for a room with `sliceBy`
  // collections. With it, the core sends each write on a sliced channel only to
  // the sockets subscribed to that row's slice, and the host must pass those same
  // connection objects to `connect` and `handleMessage`, and call `disconnect` on
  // close. Without it, sliced writes go out through `broadcast` to the whole
  // audience, which is correct but sends every client every slice
  // (docs/architecture.md §18).
  connections?: () => Iterable<PartyDbConnection>
  // the party-db connections of one audience: `getConnections(audienceTag(audience))`,
  // wrapped as above. A collection whose read grant names an owner and a role, or
  // several roles, needs it, and `init` refuses to start without it: one user can
  // match two of those audiences, so the core looks up each role's and each owner's
  // sockets and sends each socket its own frame.
  connectionsOf?: (audience: Exclude<Audience, 'all'>) => Iterable<PartyDbConnection>
  // read on each load: the current `loadViewer` hook, or undefined. A collection
  // with an expression read rule calls it, then gives the rule its result as the
  // viewer; without it, the rule receives `{ uid, roles }`. Needs `connections`.
  loadViewer?: () => LoadViewer | undefined
}

// What `connect` and `handleMessage` reply through: a bare send function, or a
// connection the core can also route sliced channels to (`connections` above).
type Target = ((message: string) => void) | PartyDbConnection

// One owner for the write-cap defaults: `PartyDbServer`'s field initializers and
// the core's option fallbacks both read these, so the two host styles can't drift.
export const DEFAULT_MAX_WRITE_BYTES = 1_048_576 // 1 MiB
export const DEFAULT_MAX_WRITE_OPS = 1_000
// how many users' loaded viewers a room keeps; the least recently used goes first
const VIEWER_CACHE_SIZE = 1_000

export class PartyDbCore {
  private adapter: PersistenceAdapter
  private collections: PartyCollection<any>[]
  private broadcast: (message: string, audience: Audience) => void
  private access: Map<string, CollectionAccess>
  // fixed by the declarations: does a connecting socket need a resolved identity?
  private readsNeedIdentity: boolean
  // the roles some read rule names; a viewer's other roles are never pinned
  private roles: Set<string>
  private auth?: () => AuthHook | undefined
  private anonRole?: string
  private maxWriteBytes: number
  private maxWriteOps: number
  private channels: Set<string>
  // channel → its `sliceBy` column, for the collections that load by slice.
  private sliceBy: Map<string, string>
  private connections?: () => Iterable<PartyDbConnection>
  private connectionsOf?: PartyDbCoreOptions['connectionsOf']
  private loadViewer?: PartyDbCoreOptions['loadViewer']
  // the channels whose read rule is an expression, and so needs a loaded viewer
  private expressionChannels: string[]
  // one loaded viewer per user and role set. The same object is handed out
  // every time, which is what lets `compiledFor` reuse a compiled rule. Lost on
  // hibernation and loaded again on first use.
  private viewers = new Map<string, { uid: string | null; viewer: Promise<Viewer> }>()
  // built on first use after construction — i.e. after every wake — from the
  // connections' own saved subscriptions.
  private routes?: SliceRoutes
  // serializes the write → seq → broadcast section. A no-op for embedded SQLite
  // (the apply is synchronous), but the contract is async for D1, where two
  // concurrent POSTs' awaits could otherwise interleave the ordering.
  private queue: Promise<unknown> = Promise.resolve()

  constructor(opts: PartyDbCoreOptions) {
    this.adapter = opts.adapter
    this.collections = opts.collections
    this.broadcast = opts.broadcast
    this.access = new Map(opts.collections.map((c) => [c.name, accessOf(c)]))
    this.readsNeedIdentity = [...this.access.values()].some((a) => a.policies.read !== 'public' && a.policies.read !== 'none')
    this.roles = rolesNamed(opts.collections)
    this.auth = opts.auth
    this.anonRole = opts.anonRole
    this.maxWriteBytes = opts.maxWriteBytes ?? DEFAULT_MAX_WRITE_BYTES
    this.maxWriteOps = opts.maxWriteOps ?? DEFAULT_MAX_WRITE_OPS
    this.channels = new Set(opts.collections.map((c) => c.name))
    this.sliceBy = new Map(opts.collections.filter((c) => c.sliceBy !== undefined).map((c) => [c.name, c.sliceBy as string]))
    this.connections = opts.connections
    this.connectionsOf = opts.connectionsOf
    this.loadViewer = opts.loadViewer
    this.expressionChannels = [...this.access.values()].filter((a) => a.expression).map((a) => a.channel)
  }

  // the slice index, or undefined when the host routes everything through
  // `broadcast` (no `connections`) or no collection is sliced.
  private sliceRoutes(): SliceRoutes | undefined {
    if (!this.connections || !this.sliceBy.size) return undefined
    if (!this.routes) {
      this.routes = new SliceRoutes([...this.sliceBy.keys()])
      for (const conn of this.connections()) this.routes.restore(conn)
    }
    return this.routes
  }

  // Forget a closed connection's subscriptions. A host that passes `connections`
  // calls this from its `onClose`; a missed call costs one failed send, after
  // which the core drops the connection anyway.
  disconnect(id: string): void {
    this.routes?.remove(id)
  }

  // Run `fn` after every previously-queued section completes, so the ordering of
  // write → seq → broadcast across concurrent writes and connects stays total.
  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn)
    this.queue = run.then(
      () => {},
      () => {},
    )
    return run
  }

  // Call once from the host's `onStart`, before any connect or write.
  async init(): Promise<void> {
    this.checkAccessConfig()
    await this.adapter.init()
    // Latch check, at boot, not on the first anonymous request: if you've opened
    // anonymous writes with `anonRole`, prove the role is real and safe now — it
    // exists, this connection can assume it, and it does NOT bypass RLS. A throw
    // here fails the host loudly at startup rather than silently accepting
    // anonymous writes that wouldn't actually be governed. Adapters with no RLS
    // (SQLite/D1) have no `verifyAnonRole` and skip this.
    if (this.anonRole) await this.adapter.verifyAnonRole?.(this.anonRole)
  }

  // Refuse to start on an access declaration the room cannot enforce as written
  // (cookbook 5): an 'owner' policy with no column, a column the schema lacks or
  // types as something that cannot be a user id, an 'owner' policy on an adapter
  // that cannot read the prior row.
  private checkAccessConfig(): void {
    for (const c of this.collections) checkAccess(c)
    // Reading a prior row is what an 'owner' update or delete is authorized
    // against AND what an 'owner' read is fanned out by, so one flag
    // (`CollectionAccess.needsPrior`) answers for both — the boot check and the
    // per-op read cannot disagree about which collections need `readRows`.
    if (!this.adapter.readRows) {
      const needsPrior = this.collections.filter((c) => this.access.get(c.name)!.needsPrior)
      if (needsPrior.length) {
        throw new Error(
          `collection(s) ${needsPrior.map((c) => `"${c.name}"`).join(', ')} use an 'owner' policy or grant, or sliceBy, ` +
            'so the room needs an adapter with readRows, to read the row as it stood before the write',
        )
      }
    }
    if (this.roles.size > MAX_ROLE_TAGS) {
      throw new Error(
        `the collections' read rules name ${this.roles.size} roles, and a socket can pin ${MAX_ROLE_TAGS}: a user holding more ` +
          'would be acknowledged writes that never reach their socket',
      )
    }
    const expression = this.collections.filter((c) => this.access.get(c.name)!.expression)
    const slicedExpression = expression.filter((c) => c.sliceBy !== undefined)
    if (slicedExpression.length) {
      throw new Error(
        `collection(s) ${slicedExpression.map((c) => `"${c.name}"`).join(', ')} combine sliceBy with an expression read rule, ` +
          'which party-db does not support yet: refreshViewer cannot resend a slice',
      )
    }
    const tailedExpression = expression.filter((c) => c.snapshot === false)
    if (tailedExpression.length) {
      throw new Error(
        `collection(s) ${tailedExpression.map((c) => `"${c.name}"`).join(', ')} combine snapshot: false with an expression read rule, ` +
          'which party-db does not support: a reconnect and refreshViewer resend the channel as a snapshot, and it has none',
      )
    }
    if (expression.length && !this.connections) {
      throw new Error(
        `collection(s) ${expression.map((c) => `"${c.name}"`).join(', ')} read by an expression rule, ` +
          'so the room needs the `connections` option to judge each socket on its own',
      )
    }
    if (!this.connectionsOf) {
      const perSocket = this.collections.filter((c) => this.access.get(c.name)!.perSocket && !this.access.get(c.name)!.expression)
      if (perSocket.length) {
        throw new Error(
          `collection(s) ${perSocket.map((c) => `"${c.name}"`).join(', ')} read by a grant that names an owner and a role, ` +
            'or several roles, so the room needs the `connectionsOf` option to send each socket its own frame',
        )
      }
    }
    if ([...this.access.values()].some((a) => !a.open) && !this.auth?.()) {
      console.warn(
        'party-db: collections declare access policies, but the room has no `auth` hook, so every request is ' +
          "anonymous: 'authed', 'owner' and role verbs are refused, and their rows are never read.",
      )
    }
  }

  // Resolve who a connecting socket belongs to, from its upgrade request, with the
  // same `auth` hook writes use. Pin the result to the socket (it survives
  // hibernation as a tag, see `viewerTags`) and pass it to `connect`,
  // `handleMessage`, and the audience lookup in `broadcast`. A hook that throws,
  // or a room with no private reads, resolves anonymous. The viewer keeps only
  // the roles some collection's rule names, since those are all it can be judged by.
  async resolveViewer(req: Request): Promise<Viewer> {
    const auth = this.auth?.()
    if (!auth || !this.readsNeedIdentity) return ANONYMOUS
    let viewer: Viewer
    try {
      viewer = viewerOf(await auth(req))
    } catch {
      return ANONYMOUS
    }
    return this.pinned(viewer)
  }

  // A viewer with only the roles some read rule names, as a socket pins it.
  private pinned(viewer: Viewer): Viewer {
    return { uid: viewer.uid, roles: viewer.roles?.filter((role) => this.roles.has(role)) ?? [] }
  }

  // `viewer` with what `loadViewer` returns for them, for the expression rules.
  // A room without expression rules hands the viewer back as it is. A failed load
  // is not kept, so the next read of that user tries the loader again.
  private loaded(viewer: Viewer): Promise<Viewer> {
    if (!this.expressionChannels.length) return Promise.resolve(viewer)
    const roles = [...(viewer.roles ?? [])].sort()
    const key = JSON.stringify([viewer.uid, roles])
    const cached = this.viewers.get(key)
    if (cached) {
      // re-inserting keeps the Map in least-recently-used order for eviction
      this.viewers.delete(key)
      this.viewers.set(key, cached)
      return cached.viewer
    }
    const entry = { uid: viewer.uid, viewer: this.load({ uid: viewer.uid, roles }) }
    this.viewers.set(key, entry)
    if (this.viewers.size > VIEWER_CACHE_SIZE) this.viewers.delete(this.viewers.keys().next().value!)
    void entry.viewer.then((loaded) => {
      if (loaded.context === LOAD_FAILED && this.viewers.get(key) === entry) this.viewers.delete(key)
    })
    return entry.viewer
  }

  private async load(who: { uid: string | null; roles: string[] }): Promise<Viewer> {
    const loader = this.loadViewer?.()
    if (!loader) return { ...who, context: who }
    try {
      return { ...who, context: await loader(who) }
    } catch (e) {
      console.error(`party-db: loadViewer failed for ${who.uid === null ? 'an anonymous viewer' : `"${who.uid}"`}; expression rules deny it every row:`, e)
      return { ...who, context: LOAD_FAILED }
    }
  }

  // The SQL each expression-rule channel's snapshot is read through, for `viewer`.
  private filterFor(viewer: Viewer): (channel: string) => Statement | undefined {
    return (channel) => {
      const access = this.access.get(channel)
      return access ? readFilter(access, viewer) : undefined
    }
  }

  // `batch` as `viewer` may read it, or null for nothing to send. A channel the
  // room does not serve has no policy and nothing to filter.
  private visible(batch: SequencedBatch, viewer: Viewer): SequencedBatch | null {
    const access = this.access.get(batch.channel)
    return access ? visibleTo(access, batch, viewer) : batch
  }

  // Send each batch this viewer may read, in order. The one send loop behind
  // `connect` and `handleMessage`, so the read filter cannot be applied in one and
  // forgotten in the other.
  private sendVisible(send: (message: string) => void, batches: SequencedBatch[], viewer: Viewer): void {
    for (const batch of batches) {
      const visible = this.visible(batch, viewer)
      if (visible) send(JSON.stringify(visible))
    }
  }

  // Serve one party-db client's connect: a reconnecting client passes
  // ?since=<lastSeq> and gets only what it missed; a fresh client gets a full
  // snapshot. We fall back to a snapshot when `since` is absent, not a valid
  // cursor, or older than the oplog still retains (replaySince → null) — never
  // a gappy delta (docs/architecture.md §8).
  //
  // Runs through the same queue as writes so the snapshot read and its send are
  // atomic w.r.t. writes — otherwise a concurrent commit could broadcast a newer
  // seq to this socket before its snapshot lands. The send loop is synchronous
  // ws.send enqueues, so the queue is never held on network I/O.
  //
  // `viewer` is who the socket belongs to (`resolveViewer`): the snapshot and the
  // delta carry only the rows its read policies allow. Omitted, it is anonymous.
  //
  // A sliced collection sends nothing here: its rows arrive per slice, in reply to
  // the client's subscribe frames (`handleMessage`, docs/architecture.md §18).
  // Pass a `PartyDbConnection` instead of a send function when the host gave the
  // core `connections`; `viewer` then comes from the connection.
  connect(target: Target, url: string | URL, viewer: Viewer = ANONYMOUS): Promise<void> {
    const { send, viewer: base, conn } = targetOf(target, viewer)
    return this.serialize(async () => {
      const who = await this.loaded(base)
      const parsed = url instanceof URL ? url : new URL(url)
      const cursor = cursorParam(parsed.searchParams.get('since'))
      const delta = cursor === null ? null : await this.adapter.replaySince(cursor)
      let batches = delta ?? (await this.adapter.snapshot(undefined, undefined, this.filterFor(who)))
      // A delta replays only what changed after the cursor, judged by the viewer
      // as it is now. Rows the client holds from before a `refreshViewer` it was
      // offline for would never be taken back, so an expression-rule channel
      // reloads whole on every connect.
      if (delta && this.expressionChannels.length) {
        const expression = new Set(this.expressionChannels)
        const reloaded: SequencedBatch[] = []
        for (const channel of this.expressionChannels) reloaded.push(...(await this.adapter.snapshot(channel, undefined, this.filterFor(who))))
        batches = [...delta.filter((b) => !expression.has(b.channel)), ...reloaded]
      }
      this.sendVisible(send, batches.filter((b) => !this.sliceBy.has(b.channel)), who)
      if (conn) this.sliceRoutes()?.reset(conn)
    })
  }

  // Serve one frame a client sent UP the socket: a subscribe or an unsubscribe
  // (docs/architecture.md §8a, §18).
  //
  // A subscribe to a channel without `sliceBy` is the re-register request: the
  // client's collection was dropped and refilled empty, so we answer with a
  // `reset` snapshot of that channel. A subscribe to a sliced channel answers with
  // the slice's delta after `since`, or its snapshot, then starts routing that
  // slice's writes to this socket.
  //
  // Everything else is dropped: a frame that isn't ours (a composed host shares
  // the socket, §15) and a channel this room doesn't serve, mirroring the client's
  // own posture on frames it can't route (#48). A drop is silent — a socket has no
  // reply channel for an error, and the client is not waiting on one.
  //
  // A subscribe runs through the same queue as writes and connects, so the read,
  // its send, and the start of routing cannot interleave with a concurrent
  // commit's broadcast: the client sees the reply, then every seq after it.
  handleMessage(target: Target, message: unknown, viewer: Viewer = ANONYMOUS): Promise<void> {
    const frame = parseFrame(message, isUpFrame)
    if (!frame) return Promise.resolve()
    const { send, viewer: base, conn } = targetOf(target, viewer)
    if (!('subscribe' in frame)) {
      if (!conn || !this.sliceBy.has(frame.unsubscribe)) return Promise.resolve()
      // queued behind any subscribe this socket sent first, which records its slice
      // only when its section runs
      return this.serialize(async () => this.sliceRoutes()?.unsubscribe(conn, frame.unsubscribe, frame.slice ?? null))
    }
    const channel = frame.subscribe
    if (!this.channels.has(channel)) return Promise.resolve()
    return this.serialize(async () => {
      const who = await this.loaded(base)
      if (!this.sliceBy.has(channel)) {
        // an adapter that ignores the argument hands back every channel; send only
        // the one that was asked for, as this socket's user may read it.
        const batches = await this.adapter.snapshot(channel, undefined, this.filterFor(who))
        return this.sendVisible(send, batches.filter((b) => b.channel === channel), who)
      }
      await this.answerSubscribe(send, frame, who)
      if (conn) this.sliceRoutes()?.subscribe(conn, channel, frame.slice ?? null)
    })
  }

  // The reply to a subscribe on a sliced channel: the delta after `since` when the
  // `_oplog` still holds it, else a snapshot. Either way it ends in a batch marked
  // `ready` (and `slice`), which is what settles the client's load.
  private async answerSubscribe(send: (message: string) => void, frame: SubscribeFrame, viewer: Viewer): Promise<void> {
    const channel = frame.subscribe
    const slice = frame.slice
    const column = this.sliceBy.get(channel)!
    const id = slice === undefined ? null : idOf(slice)
    // The adapter may hand back more than it was asked for (persistence.ts), so
    // every batch is narrowed to the channel and slice here, and marked with it.
    const reply = (batches: SequencedBatch[]): SequencedBatch[] =>
      batches
        .filter((b) => b.channel === channel)
        .map((b) => (slice === undefined ? b : { ...b, slice, ops: b.ops.filter((op) => id !== null && idOf(op.value[column]) === id) }))
    const cursor = frame.since === undefined ? null : cursorParam(String(frame.since))
    const delta = cursor === null ? null : await this.adapter.replaySince(cursor, channel)
    if (delta === null) return this.sendVisible(send, reply(await this.adapter.snapshot(channel, slice)), viewer)
    const marker: SequencedBatch = { channel, seq: delta.at(-1)?.seq ?? cursor!, ops: [], ready: true }
    this.sendVisible(send, [...reply(delta).filter((b) => b.ops.length), ...reply([marker])], viewer)
  }

  // Serve one POST /write. The WHOLE body commits in one transaction, so a
  // cross-collection write (e.g. a post + its tags) is all-or-nothing — matching
  // the client's atomic intent.
  async handleWrite(req: Request): Promise<Response> {
    if (req.method !== 'POST') return new Response('not found', { status: 404 })

    // bound memory per request BEFORE buffering the body: trust content-length
    // when the client sends one, and re-check the actual text for those that don't.
    const declared = Number(req.headers.get('content-length'))
    if (this.maxWriteBytes > 0 && declared > this.maxWriteBytes) {
      await drain(req)
      return Response.json({ error: `write too large (max ${this.maxWriteBytes} bytes)` } satisfies WriteReject, { status: 413 })
    }
    const text = await req.text()
    if (this.maxWriteBytes > 0 && text.length > this.maxWriteBytes) {
      return Response.json({ error: `write too large (max ${this.maxWriteBytes} bytes)` } satisfies WriteReject, { status: 413 })
    }

    let body: WriteBatch[]
    try {
      body = JSON.parse(text) as WriteBatch[]
    } catch {
      return Response.json({ error: 'invalid JSON body' } satisfies WriteReject, { status: 400 })
    }
    if (!Array.isArray(body)) {
      return Response.json({ error: 'body must be a WriteBatch[]' } satisfies WriteReject, { status: 400 })
    }
    for (const batch of body) {
      if (!this.channels.has(batch?.channel)) {
        return Response.json({ error: `unknown channel: ${batch?.channel}`, channel: batch?.channel } satisfies WriteReject, {
          status: 400,
        })
      }
      if (!Array.isArray(batch.ops)) {
        return Response.json({ error: `ops must be an array (channel: ${batch.channel})`, channel: batch.channel } satisfies WriteReject, {
          status: 400,
        })
      }
    }
    // The op cap is counted before any op is shaped: a body far over it is
    // rejected without walking every op it carries, which is what the cap is for.
    const opCount = body.reduce((n, b) => n + b.ops.length, 0)
    if (this.maxWriteOps > 0 && opCount > this.maxWriteOps) {
      return Response.json({ error: `write carries too many ops (max ${this.maxWriteOps})` } satisfies WriteReject, { status: 413 })
    }
    for (const batch of body) {
      if (batch.ops.some((op) => !isWritableOp(op))) {
        return Response.json(
          { error: `each op needs a type of insert/update/delete and an object value (channel: ${batch.channel})`, channel: batch.channel } satisfies WriteReject,
          { status: 400 },
        )
      }
      // A row never changes slice: the clients watching the old slice would keep a
      // copy nothing ever removes (§18). The client sends only changed columns on
      // an update (§16), so a slice column in one means it changed.
      const column = this.sliceBy.get(batch.channel)
      if (column !== undefined && column !== this.access.get(batch.channel)!.key && batch.ops.some((op) => op.type === 'update' && column in op.value)) {
        return Response.json(
          { error: `the slice column "${column}" cannot change (channel: ${batch.channel})`, channel: batch.channel } satisfies WriteReject,
          { status: 400 },
        )
      }
    }

    // resolve the writer's identity fresh for THIS POST, before opening any
    // transaction, so it can be injected into the write (Postgres RLS). The hook
    // itself is also read fresh, so its presence — which flips anonymous writes
    // to fail-closed below — is judged at write time, not at boot. A verifier
    // that throws (malformed/expired token) is an auth failure → 401, not a 500;
    // the app's lobby gate may also have refused earlier, this is belt-and-braces.
    const auth = this.auth?.()
    let identity: WriteIdentity | null = null
    if (auth) {
      try {
        identity = await auth(req)
      } catch {
        return Response.json({ error: 'unauthorized' } satisfies WriteReject, { status: 401 })
      }
    }

    // The anonymous case — no resolved claims or role — is fail-closed. `anonRole`
    // is the deliberate latch: set → run as that low-privilege role; unset (with
    // `auth` in use) → reject before any SQL, rather than run identity-less, which
    // on a privileged connection would bypass RLS. With no `auth` hook at all this
    // block is inert: the write proceeds as the connection role, as a non-RLS
    // server always has.
    if (!identity?.claims && !identity?.role) {
      if (this.anonRole) {
        identity = { role: this.anonRole }
      } else if (auth) {
        return Response.json({ error: 'authentication required' } satisfies WriteReject, { status: 401 })
      }
      // else: no `auth` hook at all → anonymous is fine, `identity` stays null and
      // the write proceeds as the connection role, as a non-RLS server always has.
    }

    // The access policies (cookbook 5): each op's verb against its collection's
    // policy, the owner column stamped or checked, before any transaction opens.
    // The stored-row half of an 'owner' update or delete runs inside the queue.
    const viewer = viewerOf(identity)

    let sequenced: SequencedBatch[]
    try {
      sequenced = await this.commitSection(gateWrite(this.access, body, viewer), identity ?? undefined, viewer)
    } catch (e) {
      // a constraint rejection is the database's verdict on the DATA — hand it
      // back faithfully (409) so the client can roll back and report it. Anything
      // else (missing table, adapter bug) is an internal fault: log the detail
      // server-side and keep the response generic, or we'd echo schema internals
      // to any writer and mislabel 500-class faults as data rejections.
      //
      // A missed update (§16) carries its own rejection; otherwise the adapter
      // classifies if it can (Postgres reads SQLSTATE + constraint name off the
      // error), and adapters without a classifier (embedded + D1) fall through to
      // the SQLite-message regex. The rejection picks the status too — 409 for an
      // integrity conflict (default), 403 for an RLS denial — stripped from the
      // client body.
      // an access refusal (401/403) and a missed update (409) both carry their own
      // rejection, so they render through the one path the adapter's verdicts use.
      const rejection =
        e instanceof MissedUpdateError || e instanceof AccessDenied ? e.rejection : this.adapter.classifyError?.(e)
      if (rejection) {
        const { status = 409, ...reject } = rejection
        return Response.json(reject satisfies WriteReject, { status })
      }
      if (isConstraintError(e)) {
        return Response.json({ error: messageOf(e), ...constraintOf(e) } satisfies WriteReject, { status: 409 })
      }
      console.error('party-db write failed:', e)
      return Response.json({ error: 'internal error applying write' } satisfies WriteReject, { status: 500 })
    }

    // `changed` carries the resolved rows for a caller that holds no stream
    // subscription; `accepted` is the match token it awaits on the stream. Both
    // hold only what the writer may read: a batch the writer cannot read never
    // streams back to it, so waiting on it would only time out.
    const reader = sequenced.some((b) => this.expressionChannels.includes(b.channel)) ? await this.loaded(this.pinned(viewer)) : viewer
    const readable = sequenced.map((b) => this.visible(b, reader)).filter((b): b is SequencedBatch => b !== null)
    const ack: WriteAck = {
      accepted: readable.map((b) => ({ channel: b.channel, seq: b.seq })),
      changed: readable,
    }
    return Response.json(ack)
  }

  // Commit batches into the room exactly as a POST does: one transaction for the
  // whole call, a `seq` and an `_oplog` entry per batch, then fan-out through the
  // host's `broadcast`. Returns the sequenced batches — the resolved rows the
  // database committed, each with its seq.
  //
  // Call it for a write the SERVER authors: a job, an agent, host code running in
  // the room's own DO. Writing those rows with your own SQL instead splits the
  // room — the rows reach a freshly-connecting client through the snapshot, but
  // never reach an already-connected one and never appear in a reconnect delta.
  //
  // Two properties come with the queue this runs through. Ordering holds:
  // `commit` shares the `serialize` queue with concurrent POSTs, so broadcast
  // order stays equal to seq order. And it sits BELOW the HTTP path's size, shape
  // and token checks — right for a write the server itself authors, since the
  // caller is privileged host code. Pass `identity` to have the database judge it
  // anyway (Postgres RLS); omit it and the write runs as the connection's role.
  //
  // A rejection from the database THROWS. `handleWrite` turns that into a
  // 409/403/500; host code catches it however it reports its own failures.
  //
  // Host-authored writes skip the access policies' write gate — the host is
  // trusted — but their fan-out still follows each collection's read policy, so a
  // write to an 'owner'-read collection still reads each row's prior owner. That
  // is what lets a host reassign an owner column: the new owner is sent the row
  // and the old owner is sent a delete.
  commit(batches: WriteBatch[], identity?: WriteIdentity): Promise<SequencedBatch[]> {
    return this.commitSection(batches, identity)
  }

  // Load `uid`'s viewer again and send each of their live sockets a `reset`
  // snapshot of every expression-rule channel, read under the new viewer. Call it
  // when something an expression rule reads about the user changes, such as their
  // friends list (cookbook 6). Until then, the old viewer keeps judging their reads.
  // Runs in the write queue, so no write's fan-out interleaves with the resend.
  refreshViewer(uid: string): Promise<void> {
    return this.serialize(async () => {
      for (const [key, entry] of this.viewers) if (entry.uid === uid) this.viewers.delete(key)
      if (!this.expressionChannels.length || !this.connections) return
      for (const conn of this.connections()) {
        if (conn.viewer.uid !== uid) continue
        const viewer = await this.loaded(conn.viewer)
        for (const channel of this.expressionChannels) {
          const batches = await this.adapter.snapshot(channel, undefined, this.filterFor(viewer))
          const send = (message: string) => conn.send(message)
          this.sendVisible(send, batches.filter((b) => b.channel === channel), viewer)
        }
      }
    })
  }

  // The serialized write → seq → broadcast section. With a `viewer`, it first
  // checks every 'owner' update and delete against the stored row, inside the
  // queue, so no other write can change that row between the check and the commit.
  private commitSection(batches: WriteBatch[], identity?: WriteIdentity, viewer?: Viewer): Promise<SequencedBatch[]> {
    return this.serialize(async () => {
      const sequenced = await this.adapter.write(await this.withPriorRows(batches, viewer), identity)
      // broadcast only after the commit succeeds, inline inside the queued
      // section, which is what keeps broadcast order == seq order.
      for (const batch of sequenced) await this.fanOut(batch)
      return sequenced
    })
  }

  // Read each written row as it stands BEFORE the write, and stamp it onto the op.
  // A `viewer` also gets the 'owner' update/delete authorized against it; a host
  // write has no viewer and skips that, but still needs the read, because an
  // 'owner' read fans out by who owned the row before as well as after.
  //
  // The channels are read concurrently: each is a round trip on D1 and Postgres,
  // and this runs inside the queue, where the whole room waits on it.
  private async withPriorRows(batches: WriteBatch[], viewer?: Viewer): Promise<WriteBatch[]> {
    const needed = storedKeysNeeded(this.access, batches)
    if (!needed.size) return batches
    const read = await Promise.all(
      [...needed].map(async ([channel, keys]) => {
        const key = this.access.get(channel)!.key
        const rows = (await this.adapter.readRows?.(channel, keys)) ?? []
        return [channel, new Map(rows.map((row) => [String(row[key]), row]))] as const
      }),
    )
    return applyPriorRows(this.access, batches, new Map(read), viewer)
  }

  // Send one committed batch to the sockets allowed to read it: everyone for a
  // public collection (one serialization, §9's fast path), otherwise per audience.
  private async fanOut(batch: SequencedBatch): Promise<void> {
    const access = this.access.get(batch.channel)
    if (!access) return this.broadcast(JSON.stringify(batch), 'all')
    const column = this.sliceBy.get(batch.channel)
    if (column !== undefined) {
      const routes = this.sliceRoutes()
      if (routes) {
        const keys = new Set<string>()
        for (const op of batch.ops) {
          const id = idOf(op.value[column])
          if (id !== null) keys.add(subscriptionKey(id))
        }
        return this.sendEach(routes.recipients(batch.channel, keys), batch, access, (conn) => routes.remove(conn.id))
      }
    }
    if (access.expression) return this.sendEach(this.connections!(), batch, access)
    if (access.perSocket) {
      const conns = new Map<string, PartyDbConnection>()
      for (const audience of readersOf(access, batch)) for (const conn of this.connectionsOf!(audience)) conns.set(conn.id, conn)
      return this.sendEach(conns.values(), batch, access)
    }
    for (const { audience, batch: frame } of audiencesOf(access, batch)) this.broadcast(JSON.stringify(frame), audience)
  }

  // Send one committed batch to each of `conns` as its own user may read it, so no
  // socket gets an op twice. A frame many sockets share — the whole batch, or one
  // owner's rows — is serialized once.
  private async sendEach(
    conns: Iterable<PartyDbConnection>,
    batch: SequencedBatch,
    access: CollectionAccess,
    onFail?: (conn: PartyDbConnection) => void,
  ): Promise<void> {
    const serialized = new Map<unknown, string>()
    const targets = [...conns]
    const viewers = access.expression ? await Promise.all(targets.map((conn) => this.loaded(conn.viewer))) : targets.map((conn) => conn.viewer)
    for (const [i, conn] of targets.entries()) {
      const viewer = viewers[i]!
      const frame = visibleTo(access, batch, viewer)
      if (!frame) continue
      const shared = frame === batch ? batch : access.expression ? viewer : viewer.uid
      let message = serialized.get(shared)
      if (message === undefined) serialized.set(shared, (message = JSON.stringify(frame)))
      try {
        conn.send(message)
      } catch {
        onFail?.(conn)
      }
    }
  }
}

// Normalize what `connect` / `handleMessage` were handed.
function targetOf(target: Target, viewer: Viewer): { send: (message: string) => void; viewer: Viewer; conn?: PartyDbConnection } {
  if (typeof target === 'function') return { send: target, viewer }
  return { send: (message) => target.send(message), viewer: target.viewer, conn: target }
}

// Parse the `?since` query param into a usable cursor. null → snapshot: missing,
// or garbage (NaN, negative, non-integer) that we won't turn into a `seq > NaN`
// query that silently returns nothing.
function cursorParam(raw: string | null): number | null {
  if (raw === null) return null
  const n = Number(raw)
  return Number.isInteger(n) && n >= 0 ? n : null
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

// SQLite phrases every constraint rejection with this substring; anything else
// coming out of the adapter is an internal fault, not a data verdict.
function isConstraintError(e: unknown): boolean {
  return /constraint failed/i.test(messageOf(e))
}

// best-effort: pull the offending constraint out of a SQLite error message like
// "UNIQUE constraint failed: todos.id". Absent on non-constraint errors. The kind
// can be two words ("NOT NULL", "FOREIGN KEY", which names no target), and
// workerd appends ": SQLITE_CONSTRAINT …" after the target.
function constraintOf(e: unknown): { constraint?: string } {
  const m = /(NOT NULL|FOREIGN KEY|PRIMARY KEY|UNIQUE|CHECK) constraint failed(?:: (.+?))?(?=: SQLITE_|$)/i.exec(messageOf(e))
  if (!m) return {}
  const kind = m[1]!.toUpperCase()
  return { constraint: m[2] ? `${kind}: ${m[2]}` : kind }
}
