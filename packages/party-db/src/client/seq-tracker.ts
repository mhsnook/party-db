// Settlement, pulled out of SyncClient so it's a pure unit (no transport) and so
// the "what if the seq never streams back" case has a home: a timeout that
// rejects, instead of a promise that hangs forever.
//
// It tracks a per-channel high-water mark over `Cursor`s and resolves a waiter as
// soon as the mark reaches its seq. seq is room-monotonic and arrives in order, so
// a high-water mark is enough — and it stays O(channels), not O(writes-ever-seen).
// The comparator is injectable: numeric DO seqs are the default; a v2 Postgres LSN
// (string) is "swap the comparator," nothing else.

import type { Cursor, SequencedBatch } from '../protocol.ts'

export type CursorCompare = (a: Cursor, b: Cursor) => number

// Default comparator: numeric seqs compare numerically. String cursors fall back
// to plain string comparison — fine for fixed-width/zero-padded cursors; a
// structured cursor like a Postgres LSN should pass its own comparator.
export function compareCursor(a: Cursor, b: Cursor): number {
  if (typeof a === 'number' && typeof b === 'number') return a - b
  const as = String(a)
  const bs = String(b)
  return as < bs ? -1 : as > bs ? 1 : 0
}

type Waiter = {
  channel: string
  seq: Cursor
  resolve: () => void
  reject: (e: Error) => void
  // which life of the room's log `seq` counts in, when the ack said
  epoch?: string
  // the room has moved on from that life, so no mark will ever compare with `seq`
  outdated?: boolean
  timer?: ReturnType<typeof setTimeout>
}

export class SeqTracker {
  private highest = new Map<string, Cursor>()
  private room?: Cursor
  private waiters = new Set<Waiter>()
  epoch?: string
  private ended = new Set<string>()

  constructor(private compare: CursorCompare = compareCursor) {}

  // highest cursor observed on a channel (undefined if none yet).
  highWater(channel: string): Cursor | undefined {
    return this.highest.get(channel)
  }

  // highest cursor observed on any channel. The room sends in seq order, so every
  // row the client was subscribed to, up to this cursor, has arrived.
  roomHigh(): Cursor | undefined {
    return this.room
  }

  // Record an applied cursor and resolve any waiters the mark now satisfies. Never
  // lowers the mark — an out-of-order straggler can't un-settle a later write.
  observe(channel: string, seq: Cursor): void {
    const prev = this.highest.get(channel)
    if (prev === undefined || this.compare(seq, prev) > 0) this.highest.set(channel, seq)
    if (this.room === undefined || this.compare(seq, this.room) > 0) this.room = seq
    const mark = this.highest.get(channel) as Cursor
    for (const w of this.waiters) {
      if (w.channel === channel && (w.outdated || (this.current(w.epoch) && this.compare(mark, w.seq) >= 0))) this.settle(w)
    }
  }

  // Resolve once `seq` has been observed on `channel`. If `timeoutMs` is given (and
  // finite) and the seq hasn't arrived by then, reject — the caller surfaces/retries
  // instead of hanging forever. (§7: we wait on the stream, not the bare ack, so the
  // overlay doesn't flicker; reconnect's `?since` is the real re-delivery path, which
  // is why a timeout here is safe — a committed write still arrives on reconnect.)
  waitFor(channel: string, seq: Cursor, timeoutMs?: number, epoch?: string): Promise<void> {
    const mark = this.highest.get(channel)
    const outdated = epoch !== undefined && this.ended.has(epoch)
    if (mark !== undefined && (outdated || (this.current(epoch) && this.compare(mark, seq) >= 0))) return Promise.resolve()
    return new Promise<void>((resolve, reject) => {
      const w: Waiter = { channel, seq, epoch, outdated, resolve, reject }
      if (timeoutMs !== undefined && Number.isFinite(timeoutMs)) {
        w.timer = setTimeout(() => {
          this.waiters.delete(w)
          reject(new Error(`settlement timed out after ${timeoutMs}ms (channel "${channel}", seq ${seq})`))
        }, timeoutMs)
        // a pending settlement shouldn't keep a Node process alive (no-op in browsers)
        ;(w.timer as { unref?: () => void }).unref?.()
      }
      this.waiters.add(w)
    })
  }

  private settle(w: Waiter): void {
    if (w.timer) clearTimeout(w.timer)
    this.waiters.delete(w)
    w.resolve()
  }

  // Reject every pending waiter — e.g. the stream closed for good, so nothing will
  // settle. Callers get a rejection (→ rollback/retry) rather than a silent hang,
  // and pass the error themselves so one cause reaches the app as one class.
  rejectAll(error: Error): void {
    for (const w of this.waiters) {
      if (w.timer) clearTimeout(w.timer)
      w.reject(error)
    }
    this.waiters.clear()
  }

  // Whether the room's seqs started over before this frame: it names another epoch, or it
  // is a snapshot from before a seq we have seen, as after a restored backup. Every mark is
  // then forgotten. A write acknowledged in an epoch that ended settles on its channel's
  // next frame: a snapshot, which shows that the row is gone.
  restarts({ epoch, seq, reset }: Partial<SequencedBatch> & { seq: Cursor }): boolean {
    if (epoch === undefined) return false
    const entered = epoch !== this.epoch
    const restarted = entered ? this.epoch !== undefined : !!reset && this.room !== undefined && this.compare(seq, this.room) < 0
    if (entered) {
      if (this.epoch !== undefined) this.ended.add(this.epoch)
      this.ended.delete(epoch)
      this.epoch = epoch
      for (const w of this.waiters) w.outdated = !this.current(w.epoch)
    }
    if (restarted) {
      this.highest.clear()
      this.room = undefined
    }
    return restarted
  }

  // Whether a seq from `epoch` compares with our marks. One that doesn't is usually from a
  // room that restarted before our socket caught up, so its frames are still to come.
  private current(epoch: string | undefined): boolean {
    return epoch === undefined || this.epoch === undefined || epoch === this.epoch
  }

  // Start over: reject every waiter and forget every mark.
  reset(error: Error): void {
    this.rejectAll(error)
    this.highest.clear()
    this.room = undefined
  }
}
