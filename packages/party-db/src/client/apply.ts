// The client's batch-apply helper. Given an ordered batch of WriteEvents, bracket
// them in one begin()/commit() window (so a multi-op batch lands atomically),
// replay each op, then signal markReady.
//
// This drives TanStack DB's own sync({ begin, write, commit, markReady }) — the
// client collection is the only sink. It is NOT a "both sides" interpreter: the
// server (SQLite) and any future target (Postgres) have their OWN apply, because
// their transaction boundary (the whole /write POST) and their seq assignment
// don't fit this per-batch shape. What's shared across targets is the WIRE TYPES
// (protocol.ts) and the apply CONTRACT ("atomic, in order") — not this loop.

import { idOf, type SequencedBatch, type WriteEvent } from '../protocol.ts'

type Key = string | number

// The callbacks a single collection exposes to the apply loop. On the client
// these are exactly TanStack DB's sync({ begin, write, commit, markReady, truncate }).
export type ChannelSink = {
  begin: () => void
  write: (op: WriteEvent | { type: 'delete'; key: Key }) => void
  // TanStack returns a receipt: `true` once the writes are visible, or a promise
  // that resolves when they become visible (they wait for an in-flight optimistic
  // transaction to settle).
  commit: () => true | Promise<void> | void
  markReady: () => void
  // clear the collection before applying. TanStack DB's own sync param; called
  // only for `reset` batches, and only inside a begin/commit window.
  truncate: () => void
}

// How to tell which slice a row is in, and which rows the collection holds
// (docs/architecture.md §18).
export type SliceRows = {
  key: string
  column: string
  // the rows the room sent that the collection still holds, optimistic writes left out
  rows: () => Iterable<[Key, object]>
}

// Apply one ordered batch to one channel's sink. begin/commit bracket the batch so
// a multi-op batch (add a post AND tag it) lands atomically. A `reset` batch
// replaces rather than appends: it truncates first, in the same window, so the
// clear and the reload land in one commit (docs/architecture.md §8). On a sliced
// collection, a reset that names a `slice` replaces only that slice's rows.
//
// Every insert is written as an update. TanStack upserts an update to a missing key,
// so a row that arrives twice cannot throw a duplicate-key error, and a cursor only
// has to be a lower bound.
export function applyBatch(sink: ChannelSink, batch: SequencedBatch, slicing?: SliceRows): true | Promise<void> {
  let receipt: true | Promise<void> = true
  // a zero-op reset still opens the window — an emptied room must clear too;
  // a non-reset empty batch stays a no-op.
  if (batch.reset || batch.ops.length) {
    sink.begin()
    if (batch.reset && slicing && batch.slice !== undefined) {
      const id = idOf(batch.slice)
      const stale = [...slicing.rows()].filter(([, row]) => id !== null && idOf((row as Record<string, unknown>)[slicing.column]) === id).map(([key]) => key)
      for (const key of stale) sink.write({ type: 'delete', key })
    } else if (batch.reset) {
      sink.truncate()
    }
    for (const op of batch.ops) sink.write(op.type === 'insert' ? { ...op, type: 'update' } : op)
    const committed = sink.commit()
    if (committed instanceof Promise) receipt = committed
  }
  if (batch.ready) sink.markReady()
  return receipt
}
