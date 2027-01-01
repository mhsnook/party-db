// What one channel is subscribed to, and how far each subscription has got
// (docs/architecture.md §8, §18).
//
// A scope is what one subscribe covers: the whole channel, or one slice of it. An
// unsliced channel has one scope, the whole channel. A `sliceBy` channel has one per
// slice its live queries want. Each scope keeps its own cursor, a lower bound: every op
// for the scope up to that seq has been applied, or waits to be.
//
// A socket is in the room's broadcast audience before its subscribes are answered. So
// while a scope waits for the ops after its cursor, live ones are left out: the reply is
// read after them and carries them again, behind the older ones the scope is missing. A
// scope with no cursor takes them, since the snapshot it waits for replaces everything.

import { idOf, subscriptionKey, type Cursor, type SequencedBatch, type SliceValue, type SubscribeFrame, type UpFrame, type WriteEvent } from '../protocol.ts'
import type { SliceRows } from './apply.ts'
import type { CursorCompare } from './seq-tracker.ts'
import type { SliceTarget } from './slices.ts'

type Waiter = { resolve: () => void; reject: (error: Error) => void }

type Scope = {
  target: SliceTarget
  // how many live queries want this slice
  refs: number
  cursor?: Cursor
  // the `ref` of the subscribe this scope waits on
  ask?: number
  // a live op was left out while waiting, so a write's seq has gone by unapplied
  withheld: boolean
  loaded: boolean
  waiters: Waiter[]
}

// What the scopes need from the client that owns the socket.
export type ScopeLink = {
  // false when the frame can't go up now; the next open asks again
  send: (frame: UpFrame) => boolean
  // a number no earlier subscribe on this page carried
  nextRef: () => number
  compare: CursorCompare
  // the highest seq any channel has applied
  latest: () => Cursor | undefined
  // every op of this channel up to `seq` that this client wants has been applied
  settled: (seq: Cursor) => void
}

const WHOLE = subscriptionKey(null)

export class ChannelScopes {
  private scopes = new Map<string, Scope>()
  // the cursors of slices no query wants now. Their rows stay in the collection, so
  // subscribing again asks only for what changed since.
  private released = new Map<string, Cursor>()
  // the highest seq seen for this channel, until `settled` reports it
  private owed?: Cursor
  // set by a dispose that failed its waiters: the collection was replaced or the
  // client closed, so a query still on it must not subscribe on the next socket
  private retired?: Error
  // for a `sliceBy` channel, the slice each row in the collection is in, by the row's key
  private sliceOfRow = new Map<unknown, string>()

  constructor(
    readonly channel: string,
    private link: ScopeLink,
    // set for a `sliceBy` channel
    readonly slicing?: SliceRows,
  ) {}

  // ---- the whole channel, for one without `sliceBy` ----

  // Want the whole channel from nothing: the collection behind it is new or emptied.
  want(): void {
    this.scopes.set(WHOLE, newScope(null))
  }

  // Stop wanting it. The room keeps sending it, and `take` drops it.
  forget(): void {
    this.scopes.delete(WHOLE)
    this.settle()
  }

  get whole(): { cursor?: Cursor; ask?: number } | undefined {
    return this.scopes.get(WHOLE)
  }

  // The subscribes a dial carries, so the room answers them with the connect.
  dial(): SubscribeFrame[] {
    return [...this.scopes.values()].map((scope) => this.asking(scope))
  }

  // The next socket's room sends this channel without being asked, and marks no end to it.
  // What was left out comes again, so its seq is not owed yet.
  stopAsking(): void {
    const scope = this.scopes.get(WHOLE)
    if (!scope) return
    scope.ask = undefined
    if (!scope.withheld) return
    scope.withheld = false
    this.owed = undefined
  }

  // The next socket replays every op after `seq`, older ones this channel already took
  // included. Until it has them all again, a cursor past `seq` would skip some of them.
  rewind(seq: Cursor): void {
    const scope = this.scopes.get(WHOLE)
    if (scope?.cursor !== undefined) scope.cursor = seq
  }

  // ---- every channel ----

  // A new socket holds no subscriptions: ask for each scope again, from its cursor.
  subscribe(): void {
    for (const scope of this.scopes.values()) this.ask(scope)
  }

  // The part of a frame this channel applies, or null when it applies none of it: it
  // answers a subscribe nobody waits on now, or nobody wants the channel.
  take(batch: SequencedBatch): SequencedBatch | null {
    // a connect that carried no subscribes is answered with resets that name no `ref`
    if (batch.ref === undefined && !batch.reset && !batch.ready) return this.takeLive(batch)
    const scope = this.scopes.get(subscriptionKey(batch.slice ?? null))
    if (batch.ref !== undefined && scope?.ask !== batch.ref) return this.pass(batch, scope)
    if (!scope && (batch.slice !== undefined || !this.slicing)) return this.pass(batch)
    if (batch.reset) this.emptied(batch.slice)
    const taken = this.narrow(batch, (op) => {
      if (batch.reset) return this.covering(op.value).length > 0
      return !this.heldElsewhere(this.keysOf(op.value), batch.seq, scope) && !this.movedOn(op, batch.seq, scope)
    })
    // the rows the released cursors pointed at are gone
    if (batch.reset && batch.slice === undefined) this.released.clear()
    if (scope) {
      scope.cursor = batch.reset ? batch.seq : this.later(scope.cursor, batch.seq)
      if (batch.ready) {
        // the reply was read after every frame before it was sent
        if (!batch.reset) scope.cursor = this.later(scope.cursor, this.link.latest())
        scope.ask = undefined
        scope.withheld = false
      }
    }
    return taken
  }

  // Drop a reply. Its seq still settles writes: one to a slice nobody watches now may
  // have no other frame to settle it, and TanStack holds every later row back until then.
  private pass(batch: SequencedBatch, scope?: Scope): null {
    if (!this.slicing) return null
    this.owed = this.later(this.owed, batch.seq)
    if (scope?.ask !== undefined) scope.withheld = true
    this.settle()
    return null
  }

  private takeLive(batch: SequencedBatch): SequencedBatch | null {
    if (!this.slicing) {
      const scope = this.scopes.get(WHOLE)
      if (!scope || !catchingUp(scope)) return scope ? batch : null
      this.owed = this.later(this.owed, batch.seq)
      scope.withheld = true
      return null
    }
    // the room may send a row nobody here asked for: over-delivery is its safe failure
    return this.narrow(batch, (op) => {
      const covering = this.covering(op.value)
      const behind = covering.filter(catchingUp)
      // One scope that is caught up is enough: `heldElsewhere` then keeps the older ops
      // out. One that waits for a snapshot can't do that, having no cursor.
      if (!behind.length || covering.some((scope) => scope.ask === undefined)) return covering.length > 0
      for (const scope of behind) scope.withheld = true
      return false
    })
  }

  // After a taken batch applied. A `ready` batch ends a subscribe's reply: its waiters
  // resolve once TanStack says the rows are visible.
  applied(batch: SequencedBatch, receipt: true | Promise<void>): void {
    this.owed = this.later(this.owed, batch.seq)
    this.settle()
    if (!batch.ready) return
    const scope = this.scopes.get(subscriptionKey(batch.slice ?? null))
    if (!scope || scope.loaded) return
    scope.loaded = true
    const waiters = scope.waiters.splice(0)
    Promise.resolve(receipt).then(
      () => waiters.forEach((w) => w.resolve()),
      (error: Error) => waiters.forEach((w) => w.reject(error)),
    )
  }

  // The room has sent everything up to `seq` down this socket, so a scope it has
  // answered holds all of that, whichever channel the frame was for. This is what keeps
  // a quiet scope's cursor inside the `_oplog`'s retention.
  advance(seq: Cursor): void {
    for (const scope of this.scopes.values()) {
      if (scope.ask === undefined && scope.cursor !== undefined) scope.cursor = this.later(scope.cursor, seq)
    }
  }

  // ---- slices, driven by live queries ----

  acquire(targets: SliceTarget[]): true | Promise<void> {
    if (this.retired) return Promise.reject(this.retired)
    const waits: Promise<void>[] = []
    for (const target of targets) {
      const key = subscriptionKey(target)
      let scope = this.scopes.get(key)
      if (!scope) {
        scope = newScope(target, this.released.get(key))
        this.released.delete(key)
        this.scopes.set(key, scope)
        this.ask(scope)
      }
      scope.refs++
      if (!scope.loaded) waits.push(this.wait(scope))
    }
    return waits.length ? Promise.all(waits).then(() => {}) : true
  }

  // A release waits a microtask before unsubscribing: TanStack re-loads every
  // subset right after a truncate by unloading and loading it again, and that
  // pair must not cost a round trip.
  release(targets: SliceTarget[]): void {
    for (const target of targets) {
      const key = subscriptionKey(target)
      const scope = this.scopes.get(key)
      if (!scope) continue
      scope.refs--
      if (scope.refs > 0) continue
      queueMicrotask(() => {
        if (this.scopes.get(key) !== scope || scope.refs > 0) return
        this.scopes.delete(key)
        if (scope.cursor !== undefined) this.released.set(key, scope.cursor)
        for (const w of scope.waiters.splice(0)) w.resolve()
        this.link.send(this.unsubscribeFrame(target))
        this.settle()
      })
    }
  }

  // The collection was cleaned up and its rows dropped: no cursor still applies.
  dispose(error?: Error): void {
    this.retired = error
    for (const scope of this.scopes.values()) {
      for (const w of scope.waiters.splice(0)) (error ? w.reject(error) : w.resolve())
      if (!error) this.link.send(this.unsubscribeFrame(scope.target))
    }
    this.scopes.clear()
    this.released.clear()
    this.sliceOfRow.clear()
    this.settle()
  }

  // ---- internals ----

  private ask(scope: Scope): void {
    const frame = this.asking(scope)
    if (!this.link.send(frame)) scope.ask = undefined
  }

  private asking(scope: Scope): SubscribeFrame {
    scope.ask = this.link.nextRef()
    return {
      subscribe: this.channel,
      ...(scope.target === null ? {} : { slice: scope.target }),
      ...(scope.cursor === undefined ? {} : { since: scope.cursor }),
      ref: scope.ask,
    }
  }

  private unsubscribeFrame(target: SliceTarget): UpFrame {
    return target === null ? { unsubscribe: this.channel } : { unsubscribe: this.channel, slice: target }
  }

  // The scopes a row belongs to.
  private covering(row: Record<string, unknown>): Scope[] {
    return this.keysOf(row).flatMap((key) => this.scopes.get(key) ?? [])
  }

  private keysOf(row: Record<string, unknown>): string[] {
    const key = this.sliceKey(row)
    return key === WHOLE ? [WHOLE] : [WHOLE, key]
  }

  // The key of the slice a row is in, or `WHOLE` for a row in none.
  private sliceKey(row: Record<string, unknown>): string {
    const id = this.slicing && idOf(row[this.slicing.column])
    return id ? subscriptionKey(id) : WHOLE
  }

  // Whether another scope, among `keys`, already took its rows to `seq` or past it. A
  // whole-channel reply overlaps the slices held beside it, and must not take their rows back.
  private heldElsewhere(keys: string[], seq: Cursor, scope: Scope | undefined): boolean {
    if (!this.slicing) return false
    const others = keys.flatMap((key) => this.scopes.get(key) ?? []).filter((other) => other !== scope)
    const cursors = [...others.map((other) => other.cursor), ...keys.map((key) => this.released.get(key))]
    return cursors.some((cursor) => cursor !== undefined && this.link.compare(cursor, seq) >= 0)
  }

  // Whether a replayed op is about a slice its row has since left. A row deleted and
  // created again under the same key can change slices, and each slice's reply replays
  // only its own half of that, in whichever order the slices were asked for. So the
  // slice the row left never deletes it, and never puts an older version of it back.
  private movedOn(op: WriteEvent, seq: Cursor, scope: Scope | undefined): boolean {
    const holder = this.slicing && this.sliceOfRow.get(op.value[this.slicing.key])
    if (holder === undefined || holder === this.sliceKey(op.value)) return false
    return op.type === 'delete' || this.heldElsewhere([WHOLE, holder], seq, scope)
  }

  // An unsliced channel has one scope, so it takes a batch whole or not at all.
  private narrow(batch: SequencedBatch, keep: (op: WriteEvent) => boolean): SequencedBatch {
    const { slicing } = this
    if (!slicing) return batch
    const ops = batch.ops.filter((op) => {
      if (!keep(op)) return false
      // recorded op by op: a later op in this batch can be about the same row
      if (op.type === 'delete') this.sliceOfRow.delete(op.value[slicing.key])
      else this.sliceOfRow.set(op.value[slicing.key], this.sliceKey(op.value))
      return true
    })
    return { ...batch, ops }
  }

  // A reset replaces the rows of one slice, or all of them.
  private emptied(slice: SliceValue | undefined): void {
    if (slice === undefined) return this.sliceOfRow.clear()
    const emptied = subscriptionKey(slice)
    for (const [key, held] of this.sliceOfRow) if (held === emptied) this.sliceOfRow.delete(key)
  }

  private later<A extends Cursor | undefined>(a: A, b: Cursor | undefined): A | Cursor {
    return b !== undefined && (a === undefined || this.link.compare(b, a) > 0) ? b : a
  }

  private settle(): void {
    if (this.owed === undefined || [...this.scopes.values()].some((scope) => scope.withheld)) return
    const seq = this.owed
    this.owed = undefined
    this.link.settled(seq)
  }

  private wait(scope: Scope): Promise<void> {
    return new Promise((resolve, reject) => scope.waiters.push({ resolve, reject }))
  }
}

// Waiting for the ops after its cursor, not for a snapshot.
const catchingUp = (scope: Scope): boolean => scope.ask !== undefined && scope.cursor !== undefined

const newScope = (target: SliceTarget, cursor?: Cursor): Scope => ({ target, refs: 0, cursor, withheld: false, loaded: false, waiters: [] })
