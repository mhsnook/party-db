// The transport-agnostic client engine. Owns ONE down-stream and a registry of
// collections, routes each incoming batch to its channel, and lets a writer
// await a specific seq's arrival (the settlement signal).

import type { SyncConfigRes } from '@tanstack/db'
import { applyBatch, type ChannelSink, type SliceApply } from './apply.ts'
import { ChannelSlices, sliceTargets } from './slices.ts'
import { SeqTracker, compareCursor, type CursorCompare } from './seq-tracker.ts'
import { PendingWrites } from './pending-writes.ts'
import { ClosedError, DroppedError, type AuthError } from './errors.ts'
import { CLOSE_IDENTITY_CHANGED, isSequencedBatch } from '../protocol.ts'
import type { Cursor, SequencedBatch, UpFrame, WriteAck, WriteBatch } from '../protocol.ts'

// A transport is just "a stream coming down" + "a way to push writes up".
// Today there is one impl (the DO/party transport); it stays an interface so the
// SyncClient never knows which target it's talking to.
export type Transport = {
  // `since` reads the client's cursor: the room seq every frame up to has been
  // handled. Read it on every (re)connect and send it as `?since`, so the room
  // replays only the gap; undefined means ask for a snapshot. A transport that
  // ignores it still works, at the cost of a full reload on every reconnect.
  subscribe: (onBatch: (batch: SequencedBatch) => void, opts?: { since?: () => Cursor | undefined }) => () => void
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
  // The SyncClient sends `{ subscribe: channel }` when a collection registers a
  // SECOND time — TanStack DB dropped the first sink and its rows on GC, so
  // nothing but a fresh snapshot fills it (#47) — and a subscribe per slice for a
  // `sliceBy` collection.
  //
  // Implement it if you write your own transport. Without it a re-registered
  // collection still takes whatever streams in next, but nothing marks it READY
  // again — only a `ready` batch does that, and a delta isn't one — so it sits in
  // `loading` and `preload()` never resolves. A `sliceBy` collection refuses to
  // start without it.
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

export class SyncClient {
  private sinks = new Map<string, ChannelSink>()
  // the `sliceBy` collections' subscriptions, by channel; set while registered.
  private slices = new Map<string, ChannelSlices>()
  // every channel declared `sliceBy`, registered or not. A batch for one with no
  // subscription is unwanted, and must not wait in `pending` for a register.
  private slicedChannels = new Set<string>()
  private pending = new Map<string, SequencedBatch[]>() // batches before register
  // channels that were registered and then torn down. A sink that comes back for
  // one of these is a fresh, EMPTY collection (TanStack GC dropped the rows), so
  // its register asks the server for a new snapshot — see `register`.
  private torndown = new Set<string>()
  // re-registered channels still waiting for their snapshot. A request made while
  // the socket is down goes nowhere, so each open asks again until it arrives.
  private awaitingSnapshot = new Set<string>()
  // settlement (the per-channel high-water mark + waiters + timeout) lives in a
  // pure SeqTracker, so it's testable without a transport and the timeout has a home.
  private tracker: SeqTracker
  // the room seq every frame up to has been handled: applied, buffered in
  // `pending`, or dropped as unwanted. Not the tracker's mark, which counts only
  // applied frames: a reconnect from that would replay a buffered insert, and
  // applying it twice throws a duplicate-key error.
  private received?: Cursor
  private compare: CursorCompare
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
  private tailChannels = new Set<string>()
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
    this.settleTimeoutMs = opts.settleTimeoutMs ?? DEFAULT_SETTLE_TIMEOUT_MS
    this.unsubscribe = transport.subscribe((batch) => this.route(batch), { since: () => this.received })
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
      this.waitingForOpen = false
      for (const channel of this.awaitingSnapshot) this.sendFrame({ subscribe: channel })
      for (const slices of this.slices.values()) slices.resubscribe()
    })
  }

  private sendFrame(frame: UpFrame) {
    if (this.waitingForOpen) return
    if (this.transport?.isOpen?.() ?? true) this.transport?.sendFrame?.(frame)
  }

  private route(batch: SequencedBatch) {
    // a transport we don't own can hand us a frame with no channel: it would
    // buffer under `undefined` forever, so drop it.
    if (!isSequencedBatch(batch) || this.waitingForOpen) return
    if (this.received === undefined || this.compare(batch.seq, this.received) > 0) this.received = batch.seq
    const sink = this.sinks.get(batch.channel)
    // a sliced channel with no collection has no subscriptions to fill
    if (!sink && this.slicedChannels.has(batch.channel)) return
    if (!sink) {
      // a channel we tore down refills from the snapshot its next register asks
      // for, and that snapshot supersedes anything we could hold here — so don't
      // hold it. A transport that can't ask still needs the buffer: it is the
      // only refill that channel will get.
      if (this.torndown.has(batch.channel) && this.transport?.sendFrame) return
      const buffered = this.pending.get(batch.channel) ?? []
      buffered.push(batch)
      this.pending.set(batch.channel, buffered)
      return
    }
    this.apply(sink, batch)
  }

  private apply(sink: ChannelSink, batch: SequencedBatch) {
    const slices = this.slices.get(batch.channel)
    if (batch.reset && batch.ready) this.awaitingSnapshot.delete(batch.channel)
    // the room answers a cursorless connect for a `snapshot: false` channel with an
    // empty `reset`, meaning "live from now". On a collection a reset kept, that
    // must not clear the rows it already tailed.
    if (batch.reset && !batch.ops.length && this.tailChannels.has(batch.channel)) batch = { ...batch, reset: false }
    const receipt = applyBatch(sink, batch, slices)
    slices?.applied(batch, receipt)
    this.tracker.observe(batch.channel, batch.seq)
  }

  // a collection's sync() hands us its callbacks under a channel name. The
  // returned cleanup is what TanStack DB calls when it garbage-collects the
  // collection; registering again after that is a new, empty sink.
  register(channel: string, sink: ChannelSink) {
    this.sinks.set(channel, sink)
    // a second register for this channel starts from nothing: the collection was
    // truncated with its old sink. Ask for a fresh snapshot; it arrives as a `reset`
    // batch and truncate-applies through the normal route, which is also what fires
    // `markReady` again. `route` buffered nothing for us in the meantime, so there
    // is nothing here that the snapshot would overwrite.
    if (this.torndown.delete(channel)) {
      this.awaitingSnapshot.add(channel)
      this.sendFrame({ subscribe: channel })
    }
    for (const batch of this.pending.get(channel) ?? []) this.apply(sink, batch)
    this.pending.delete(channel)
    return () => {
      // a cleanup that fires after this channel re-registered belongs to the OLD
      // sink: it must not unregister the live one.
      if (this.sinks.get(channel) !== sink) return
      this.sinks.delete(channel)
      this.awaitingSnapshot.delete(channel)
      this.torndown.add(channel)
    }
  }

  // A channel whose rows are the same for every identity: a reset keeps its
  // collection (`readsPublic`).
  // `tail` is for a `snapshot: false` collection, which has only ever tailed.
  declarePublic(channel: string, tail = false) {
    this.publicChannels.add(channel)
    if (tail) this.tailChannels.add(channel)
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
    opts: { column: string; rows: SliceApply['rows'] },
  ): Required<Pick<SyncConfigRes, 'cleanup' | 'loadSubset' | 'unloadSubset'>> {
    if (!this.transport?.sendFrame) {
      throw new Error(`collection "${channel}" sets sliceBy, which needs a transport with sendFrame to subscribe to slices`)
    }
    this.slicedChannels.add(channel)
    const slices = new ChannelSlices(channel, opts.column, opts.rows, (frame) => this.sendFrame(frame), () => this.tracker.roomHigh())
    this.sinks.set(channel, sink)
    this.slices.set(channel, slices)
    sink.markReady()
    return {
      loadSubset: (options) => slices.acquire(sliceTargets(options.where, opts.column)),
      unloadSubset: (options) => slices.release(sliceTargets(options.where, opts.column)),
      cleanup: () => {
        if (this.sinks.get(channel) !== sink) return
        this.sinks.delete(channel)
        this.slices.delete(channel)
        slices.dispose()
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
  waitForSeq(channel: string, seq: Cursor): Promise<void> {
    if (!this.transport) return Promise.reject(new ClosedError())
    return this.tracker.waitFor(channel, seq, this.settleTimeoutMs)
  }

  // Start over under the identity the transport dials as next: hang up, replace
  // every collection with a fresh one (`onReset`), and redial with no cursor.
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

  // Everything held belongs to an identity that is gone, so forget it all and let
  // fresh collections register: each asks for its snapshot on the next socket.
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
    this.received = undefined
    // a transport that reports no opens could never lift the gate
    this.waitingForOpen = this.transport?.onOpen !== undefined
    this.tracker.reset(new DroppedError())
    this.pending.clear()
    // a query still built on an old collection shows it empty, never stale
    const failures: unknown[] = []
    for (const [channel, sink] of this.sinks) {
      // everyone reads the same rows of a public channel, so it stays: the redial
      // carries no cursor, and its `reset` snapshot replaces the rows in place
      if (this.publicChannels.has(channel)) continue
      try {
        sink.begin()
        const slices = this.slices.get(channel)
        // not truncate: on an on-demand collection TanStack holds a truncate's
        // deletes back until its subsets reload, and a retired one never reloads
        if (slices) for (const [key] of [...slices.rows()]) sink.write({ type: 'delete', key })
        else sink.truncate()
        sink.commit()
      } catch (error) {
        failures.push(error)
      }
      if (!this.slicedChannels.has(channel)) this.torndown.add(channel)
      this.slices.get(channel)?.dispose(new DroppedError())
      this.slices.delete(channel)
      this.sinks.delete(channel)
      this.awaitingSnapshot.delete(channel)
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
    for (const slices of this.slices.values()) slices.dispose(new ClosedError())
    this.slices.clear()
    this.sinks.clear()
    this.pending.clear()
    this.torndown.clear()
    this.awaitingSnapshot.clear()
    this.resetListeners.clear()
    this.transport.close?.()
    this.transport = undefined
  }
}
