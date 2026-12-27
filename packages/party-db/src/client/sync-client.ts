// The transport-agnostic client engine. Owns ONE down-stream and a registry of
// collections, routes each incoming batch to its channel, and lets a writer
// await a specific seq's arrival (the settlement signal).

import type { SyncConfigRes } from '@tanstack/db'
import { applyBatch, type ChannelSink, type SliceRows } from './apply.ts'
import { ChannelScopes, type ScopeLink } from './scopes.ts'
import { sliceTargets } from './slices.ts'
import { SeqTracker, compareCursor, type CursorCompare } from './seq-tracker.ts'
import { PendingWrites } from './pending-writes.ts'
import { ClosedError, DroppedError, type AuthError } from './errors.ts'
import { CLOSE_IDENTITY_CHANGED, isSequencedBatch, sinceFrom } from '../protocol.ts'
import type { Cursor, SequencedBatch, SubscribeFrame, UpFrame, WriteAck, WriteBatch } from '../protocol.ts'

// A transport is just "a stream coming down" + "a way to push writes up".
// Today there is one impl (the DO/party transport); it stays an interface so the
// SyncClient never knows which target it's talking to.
export type Transport = {
  // `since` reads the client's cursor: every collection holds everything up to it.
  // Read it on every (re)connect and send it as `?since`, so the room replays only
  // the gap; undefined means ask for a snapshot. A transport that ignores it still
  // works, at the cost of a full reload on every reconnect.
  //
  // `subscribes` is there only when the client can also subscribe by frame
  // (`sendFrame`, `isOpen` and `onOpen` below). Read it once per dial and send the
  // result as `?subscribe=<JSON>` instead of `?since`: the room then answers each
  // collection from that collection's own cursor. When it returns undefined, read
  // `since`. A transport that ignores `subscribes` works as `since` describes.
  subscribe: (
    onBatch: (batch: SequencedBatch) => void,
    opts?: { since?: () => Cursor | undefined; subscribes?: () => SubscribeFrame[] | undefined },
  ) => () => void
  send: (batches: WriteBatch[]) => Promise<WriteAck>
  isConnecting?: () => boolean
  // we don't auto-reconnect when the down-stream is closed for auth (1008); this
  // hands that verdict to the app instead. Returns an unsubscribe.
  onAuthError?: (listener: (error: AuthError) => void) => () => void
  // hang up the down-stream, reconnect included. Optional like the two above:
  // `subscribe` + `send` is the whole seam, and everything else is a capability
  // a transport may not have.
  close?: () => void
  // send one frame UP the down-stream's socket: a subscribe or an unsubscribe
  // (docs/architecture.md §8a, §18). The replies are ordinary batches on the
  // down-stream, so there is nothing to await here.
  //
  // The SyncClient sends a subscribe for each collection it loads: one that starts
  // while the socket is open, one TanStack DB dropped on GC and started again (#47),
  // and each slice of a `sliceBy` collection.
  //
  // Implement it if you write your own transport, with `isOpen` and `onOpen`. Without
  // it a re-registered collection still takes whatever streams in next, but it stays in
  // `loading`, and `preload()` never resolves, until a reconnect reloads it. A `sliceBy`
  // collection refuses to start without it.
  sendFrame?: (frame: UpFrame) => void
  // whether `sendFrame` would reach the room right now. The SyncClient sends a
  // subscribe only while this is true, and sends every live one again on
  // `onOpen`, so a frame is never queued behind a reconnect and sent twice.
  isOpen?: () => boolean
  // the down-stream (re)connected: a new socket, with no subscriptions on it yet.
  // Returns an unsubscribe.
  onOpen?: (listener: () => void) => () => void
  // the down-stream closed, with its WebSocket close code. Returns an unsubscribe.
  onClose?: (listener: (code: number) => void) => () => void
  // hang up the down-stream and dial again now, reading `since` and the token
  // afresh. `SyncClient.reset` needs it.
  reconnect?: () => void
}

// Why every collection was replaced: the room closed the socket with
// `CLOSE_IDENTITY_CHANGED` (4001), or the app called `reset()`.
export type ResetReason = 'identity-changed' | 'requested'

export type SyncClientOptions = {
  // reject a `waitForSeq` that hasn't settled within this many ms (default 30000),
  // so a mutation can't hang forever if its seq never streams back. Pass `Infinity`
  // to wait indefinitely. A committed write is re-delivered on reconnect regardless.
  settleTimeoutMs?: number
  // override how cursors are compared (the seam for a v2 Postgres LSN).
  compareCursor?: CursorCompare
}

const DEFAULT_SETTLE_TIMEOUT_MS = 30_000

// The room keeps each socket's URL in its 16 KiB hibernation slot, beside the slices the
// socket watches (`MAX_SLOT_BYTES`). This holds about 25 collections.
const MAX_SUBSCRIBES_LENGTH = 2_560

// Counted for the page, not per client: two clients on one transport see each other's
// replies.
let refs = 0

export class SyncClient {
  private sinks = new Map<string, ChannelSink>()
  // each channel's subscriptions and cursors. An unsliced channel is here from the time
  // it is declared, a `sliceBy` one while its collection is registered.
  private scopes = new Map<string, ChannelScopes>()
  // every channel declared `sliceBy`, registered or not. A batch for one with no
  // subscription is unwanted, and must not wait in `pending` for a register.
  private slicedChannels = new Set<string>()
  private pending = new Map<string, SequencedBatch[]>() // batches before register
  // settlement (the per-channel high-water mark + waiters + timeout) lives in a
  // pure SeqTracker, so it's testable without a transport and the timeout has a home.
  private tracker: SeqTracker
  private link: Omit<ScopeLink, 'settled'>
  // whether the client can ask for a channel itself: the transport carries a subscribe,
  // and tells when a new socket needs one
  private asks: boolean
  // what the dial now in progress carries for this client: a subscribe per unsliced
  // channel, one cursor for them all, or neither, which gets them all whole. Undefined when
  // the dial read nothing from this client.
  private dialed?: 'subscribes' | 'since' | 'whole'
  private posts = new PendingWrites()
  // bumped by every reset: a write whose POST was in flight across one belongs
  // to a collection that is gone
  private generation = 0
  // after a reset, until the next socket opens: the old socket may still deliver
  // frames, or carry a subscribe, under the identity the reset left behind
  private waitingForOpen = false
  private resetListeners = new Set<(reason: ResetReason) => void>()
  private restarting = false
  private publicChannels = new Set<string>()
  private compare: CursorCompare
  private settleTimeoutMs: number
  private unsubscribe?: () => void
  private offOpen?: () => void
  private offClose?: () => void
  // dropped on close: it is the closed flag, and letting it go releases the dead
  // socket. A collection outlives us holding the cleanup closure `register`
  // returns, so anything we still point at stays alive with it.
  private transport?: Transport

  constructor(transport: Transport, opts: SyncClientOptions = {}) {
    this.transport = transport
    this.compare = opts.compareCursor ?? compareCursor
    this.tracker = new SeqTracker(this.compare)
    this.link = {
      send: (frame) => this.sendFrame(frame),
      nextRef: () => ++refs,
      compare: this.compare,
      since: (cursor) => sinceFrom(this.tracker.epoch, cursor),
      latest: () => this.tracker.roomHigh(),
    }
    this.asks = !!(transport.sendFrame && transport.isOpen && transport.onOpen)
    this.settleTimeoutMs = opts.settleTimeoutMs ?? DEFAULT_SETTLE_TIMEOUT_MS
    this.unsubscribe = transport.subscribe((batch) => this.route(batch), {
      since: () => this.dialSince(),
      ...(this.asks ? { subscribes: () => this.dialSubscribes() } : {}),
    })
    this.offClose = transport.onClose?.((code) => {
      if (code !== CLOSE_IDENTITY_CHANGED) return
      try {
        this.restart('identity-changed')
      } catch (error) {
        // rethrown on a later tick: thrown here, it would escape into the
        // transport's close handling and could stop the redial
        queueMicrotask(() => {
          throw error
        })
      }
    })
    this.offOpen = transport.onOpen?.(() => {
      const { dialed } = this
      this.dialed = undefined
      this.waitingForOpen = false
      for (const scopes of this.scopes.values()) {
        const { slicing, whole } = scopes
        // An unsliced channel asks only if the dial left it out: a collection that
        // started over since then, whose cursor went with its rows, or one the dial
        // never knew of.
        const leftOut = dialed === 'subscribes' ? whole?.ask === undefined : dialed !== 'whole' && whole?.cursor === undefined
        if (slicing || leftOut) scopes.subscribe()
      }
    })
  }

  // The subscribes for the socket being dialed, one per unsliced channel, or undefined
  // when they are too long for its URL. Slices go up by frame once it opens.
  private dialSubscribes(): SubscribeFrame[] | undefined {
    const frames = this.unsliced().flatMap((scopes) => scopes.dial())
    if (encodeURIComponent(JSON.stringify(frames)).length > MAX_SUBSCRIBES_LENGTH) return undefined
    this.dialed = 'subscribes'
    return frames
  }

  // The seq a replay of every channel must start after, or undefined when some channel
  // needs a snapshot.
  private dialSince(): Cursor | undefined {
    let lowest: Cursor | undefined
    let whole = false
    for (const scopes of this.unsliced()) {
      scopes.stopAsking()
      if (!scopes.whole) continue
      const { cursor } = scopes.whole
      if (cursor === undefined) whole = true
      else if (lowest === undefined || this.compare(cursor, lowest) < 0) lowest = cursor
    }
    if (whole) lowest = undefined
    if (lowest !== undefined) for (const scopes of this.unsliced()) scopes.rewind(lowest)
    this.dialed = lowest === undefined ? 'whole' : 'since'
    return lowest === undefined ? undefined : sinceFrom(this.tracker.epoch, lowest)
  }

  private unsliced(): ChannelScopes[] {
    return [...this.scopes.values()].filter((scopes) => !scopes.slicing)
  }

  // Whether the frame went up. False while there is no socket to carry it.
  private sendFrame(frame: UpFrame): boolean {
    if (this.waitingForOpen || !this.transport?.sendFrame || !(this.transport.isOpen?.() ?? true)) return false
    this.transport.sendFrame(frame)
    return true
  }

  private route(batch: SequencedBatch) {
    // a transport we don't own can hand us a frame with no channel: it would
    // buffer under `undefined` forever, so drop it.
    if (!isSequencedBatch(batch) || this.waitingForOpen) return
    if (this.tracker.restarts(batch)) {
      // a room that pushes every channel at connect is already sending them all
      const pushing = batch.reset && batch.ref === undefined
      for (const scopes of this.scopes.values()) scopes.restart(!pushing)
    }
    // Not on a reset: a room that pushes every channel at connect sends one per
    // channel, all at the same seq, and the ones after this may never arrive.
    if (!batch.reset) for (const scopes of this.scopes.values()) scopes.advance(batch.seq)
    let scopes = this.scopes.get(batch.channel)
    if (!scopes) {
      // Nobody declared this channel. One that registers later asks for its rows, unless
      // the transport can't ask: then this frame may be the only fill it gets.
      if (this.asks || this.slicedChannels.has(batch.channel)) return
      scopes = this.declare(batch.channel)
    }
    const taken = scopes.take(batch)
    if (!taken) return
    const sink = this.sinks.get(batch.channel)
    if (sink) return this.apply(sink, scopes, taken)
    const waiting = batch.reset ? [] : (this.pending.get(batch.channel) ?? [])
    waiting.push(taken)
    this.pending.set(batch.channel, waiting)
  }

  private apply(sink: ChannelSink, scopes: ChannelScopes, batch: SequencedBatch) {
    scopes.applied(batch, applyBatch(sink, batch, scopes.slicing))
  }

  // Load an unsliced channel, before its collection registers: its frames wait in
  // `pending`, so a collection that starts syncing later shows its rows at once.
  declare(channel: string): ChannelScopes {
    const scopes = new ChannelScopes(channel, this.linkFor(channel))
    this.scopes.set(channel, scopes)
    this.load(scopes)
    return scopes
  }

  private linkFor(channel: string): ScopeLink {
    return { ...this.link, settled: (seq) => this.tracker.observe(channel, seq) }
  }

  // Want the channel from nothing, and ask for it now if a socket can carry that.
  private load(scopes: ChannelScopes, ask = this.asks) {
    scopes.want()
    if (ask) scopes.subscribe()
  }

  // a collection's sync() hands us its callbacks under a channel name. The
  // returned cleanup is what TanStack DB calls when it garbage-collects the
  // collection; registering again after that is a new, empty sink.
  register(channel: string, sink: ChannelSink) {
    const scopes = this.scopes.get(channel) ?? this.declare(channel)
    // The channel was registered before, and this collection starts empty: whatever the
    // old one had loaded went with it. Its snapshot is also what marks this one ready.
    if (!scopes.whole || (this.sinks.has(channel) && scopes.whole.cursor !== undefined)) this.load(scopes, true)
    this.sinks.set(channel, sink)
    for (const batch of this.pending.get(channel) ?? []) this.apply(sink, scopes, batch)
    this.pending.delete(channel)
    return () => {
      // a cleanup that fires after this channel re-registered belongs to the OLD
      // sink: it must not unregister the live one.
      if (this.sinks.get(channel) !== sink) return
      this.sinks.delete(channel)
      this.unload(scopes)
    }
  }

  // The channel's rows are gone, and nothing wants them until its next register. A
  // transport that can't ask then keeps the channel wanted, so a reconnect reloads it.
  private unload(scopes: ChannelScopes) {
    if (this.transport?.sendFrame) scopes.forget()
    else scopes.want()
  }

  // A channel whose rows are the same for every identity: a reset keeps its
  // collection (`readsPublic`).
  declarePublic(channel: string) {
    this.publicChannels.add(channel)
  }

  // Call before the collection's first sync, so the room's over-delivery for it is
  // dropped rather than buffered until a register that may never come.
  declareSliced(channel: string) {
    this.slicedChannels.add(channel)
  }

  // A `sliceBy` collection's sync: no rows until a live query asks for a slice.
  // Returns TanStack's sync result — `loadSubset` / `unloadSubset` turn each live
  // query's `where` into subscriptions (docs/architecture.md §18).
  registerSliced(
    channel: string,
    sink: ChannelSink,
    opts: SliceRows,
  ): Required<Pick<SyncConfigRes, 'cleanup' | 'loadSubset' | 'unloadSubset'>> {
    if (!this.transport?.sendFrame) {
      throw new Error(`collection "${channel}" sets sliceBy, which needs a transport with sendFrame to subscribe to slices`)
    }
    this.slicedChannels.add(channel)
    const scopes = new ChannelScopes(channel, this.linkFor(channel), opts)
    this.sinks.set(channel, sink)
    this.scopes.set(channel, scopes)
    sink.markReady()
    return {
      loadSubset: (options) => scopes.acquire(sliceTargets(options.where, opts.column)),
      unloadSubset: (options) => scopes.release(sliceTargets(options.where, opts.column)),
      cleanup: () => {
        if (this.sinks.get(channel) !== sink) return
        this.sinks.delete(channel)
        this.scopes.delete(channel)
        scopes.dispose()
      },
    }
  }

  // push a set of channel batches up in one shot; resolves with the ack
  // (carries each assigned seq). One batch for a single-collection write, many
  // for a cross-collection atomic transaction.
  send(batches: WriteBatch[]) {
    // a closed client has no down-stream, so the seq this write earns could never
    // arrive: fail now rather than POST and time out 30s from now.
    if (!this.transport) return Promise.reject(new ClosedError())
    const generation = this.generation
    const post = this.transport.send(batches)
    this.posts.track(post)
    return post.then((ack) => {
      if (generation !== this.generation) throw new DroppedError()
      return ack
    })
  }

  // Writes the server has not answered yet. A reset or `close()` leaves them counted
  // and keeps the listeners: their POSTs are still out, and can still commit.
  pendingWrites(): number {
    return this.posts.count()
  }

  onPendingWrites(listener: (count: number) => void): () => void {
    return this.posts.onChange(listener)
  }

  // Resolves once every write sent before this call has been answered or has failed.
  whenIdle(): Promise<void> {
    return this.posts.whenIdle()
  }

  // resolve once `seq` has been applied on the down-stream. This is the
  // settlement signal: a write handler awaits this so the optimistic overlay
  // survives the ack->stream gap, then drops cleanly onto the synced row. Rejects
  // if it doesn't settle within the configured timeout (so the mutation can't hang).
  waitForSeq(channel: string, seq: Cursor, epoch?: string): Promise<void> {
    if (!this.transport) return Promise.reject(new ClosedError())
    return this.tracker.waitFor(channel, seq, this.settleTimeoutMs, epoch)
  }

  // Start over under the identity the transport dials as next: hang up, replace every
  // collection that identity decides with a fresh one (`onReset`), and redial.
  reset() {
    const transport = this.transport
    if (!transport) throw new ClosedError()
    if (!transport.reconnect) throw new Error('reset() needs a transport that can reconnect: it has no reconnect()')
    if (this.restarting) throw new Error('reset() was called from an onReset listener: a reset is already running')
    try {
      this.restart('requested')
    } finally {
      // even when a listener threw: the gate `restart` raised lifts only on the
      // next open, and without a redial the socket stays as the old identity
      if (this.transport === transport) transport.reconnect()
    }
  }

  // Called after a reset has emptied and detached every collection; the
  // listener puts fresh ones in their place. Returns an unsubscribe.
  onReset(listener: (reason: ResetReason) => void): () => void {
    this.resetListeners.add(listener)
    return () => this.resetListeners.delete(listener)
  }

  // What an identity decides belongs to one that is gone, so forget it and let fresh
  // collections register: each asks for its snapshot on the next socket.
  private restart(reason: ResetReason) {
    this.restarting = true
    try {
      this.drop(reason)
    } finally {
      this.restarting = false
    }
  }

  private drop(reason: ResetReason) {
    this.generation++
    // a transport that reports no opens could never lift the gate
    this.waitingForOpen = this.transport?.onOpen !== undefined
    this.tracker.reset(new DroppedError())
    // a query still built on an old collection shows it empty, never stale
    const failures: unknown[] = []
    for (const [channel, scopes] of this.scopes) {
      // everyone reads the same rows of a public channel, so it keeps them, and the
      // cursors that say how far they go
      if (this.publicChannels.has(channel)) continue
      this.pending.delete(channel)
      const sink = this.sinks.get(channel)
      if (!sink) {
        if (scopes.whole) scopes.want()
        continue
      }
      try {
        sink.begin()
        // not truncate: on an on-demand collection TanStack holds a truncate's
        // deletes back until its subsets reload, and a retired one never reloads
        if (scopes.slicing) for (const [key] of [...scopes.slicing.rows()]) sink.write({ type: 'delete', key })
        else sink.truncate()
        sink.commit()
      } catch (error) {
        failures.push(error)
      }
      this.sinks.delete(channel)
      if (scopes.slicing) {
        this.scopes.delete(channel)
        scopes.dispose(new DroppedError())
      } else this.unload(scopes)
    }
    for (const listener of this.resetListeners) {
      try {
        listener(reason)
      } catch (error) {
        failures.push(error)
      }
    }
    if (failures.length) throw failures.length === 1 ? failures[0] : new AggregateError(failures, 'reset failed in more than one place')
  }

  // One-way: a closed client never reopens, so build a new one.
  close() {
    if (!this.transport) return
    this.unsubscribe?.()
    this.unsubscribe = undefined // captures the socket handler — let it go too
    this.offOpen?.()
    this.offOpen = undefined
    this.offClose?.()
    this.offClose = undefined
    this.tracker.rejectAll(new ClosedError())
    for (const scopes of this.scopes.values()) scopes.dispose(new ClosedError())
    this.scopes.clear()
    this.sinks.clear()
    this.pending.clear()
    this.resetListeners.clear()
    this.transport.close?.()
    this.transport = undefined
  }
}
