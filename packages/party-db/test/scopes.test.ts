import { describe, it, expect, vi } from 'vitest'
import { ChannelScopes } from '../src/client/scopes.ts'
import { compareCursor } from '../src/client/seq-tracker.ts'
import type { SequencedBatch, SubscribeFrame, UpFrame } from '../src/protocol.ts'

// One channel's scopes, with the socket as a list of frames. `deliver` does what the
// SyncClient does with a frame for this channel; `elsewhere` one for another channel.
function channel(sliceBy?: string) {
  const frames: UpFrame[] = []
  const settled: unknown[] = []
  const link = { open: true }
  let ref = 0
  let latest: number | undefined
  const s = new ChannelScopes(
    'c',
    {
      send: (f) => link.open && (frames.push(f), true),
      nextRef: () => ++ref,
      compare: compareCursor,
      since: (cursor) => cursor,
      latest: () => latest,
      settled: (seq) => (settled.push(seq), (latest = Math.max(latest ?? 0, seq as number))),
    },
    sliceBy === undefined ? undefined : { column: sliceBy, rows: () => [] },
  )
  const elsewhere = (seq: number) => (s.advance(seq), void (latest = seq))
  // the ids it hands on to the collection, or null when it hands on nothing
  const deliver = (b: Partial<SequencedBatch>) => {
    const batch = { channel: 'c', seq: 0, ops: [], ...b } as SequencedBatch
    if (!batch.reset) s.advance(batch.seq)
    const taken = s.take(batch)
    if (taken) s.applied(taken, true)
    return taken && taken.ops.map((op) => op.value.id)
  }
  const last = () => frames.at(-1) as SubscribeFrame
  return { s, frames, settled, link, elsewhere, deliver, last }
}
const flush = () => new Promise<void>((r) => queueMicrotask(r))
const put = (id: string, thread?: unknown): SequencedBatch['ops'] => [{ type: 'insert', value: { id, thread } }]
const loaded = { ready: true, reset: true } as const
const any = expect.any(Number)

describe('a whole-channel scope', () => {
  function whole() {
    const c = channel()
    c.s.want()
    c.s.subscribe()
    return c
  }

  it('asks from nothing, then from its cursor, and names each ask', () => {
    const c = whole()
    expect(c.last()).toEqual({ subscribe: 'c', ref: 1 })
    c.deliver({ seq: 4, ref: 1, ...loaded })
    c.s.subscribe()
    expect(c.last()).toEqual({ subscribe: 'c', since: 4, ref: 2 })
  })

  it('leaves out a live write that overtakes its reply, and does not count its seq', () => {
    const c = whole()
    c.deliver({ seq: 4, ref: 1, ...loaded })
    c.s.subscribe()
    expect(c.deliver({ seq: 9, ops: put('new') })).toBeNull()
    c.elsewhere(10)
    expect(c.s.whole!.cursor).toBe(4)
    expect(c.settled).toEqual([4])
    // the reply was read after that write, so it carries it
    expect(c.deliver({ seq: 7, ops: put('missed'), ref: 2 })).toEqual(['missed'])
    expect(c.s.whole!.cursor).toBe(7)
    expect(c.settled).toEqual([4]) // the row of the write at 9 is still to come
    expect(c.deliver({ seq: 9, ops: put('new'), ref: 2 })).toEqual(['new'])
    c.deliver({ seq: 9, ready: true, ref: 2 })
    expect(c.s.whole!.cursor).toBe(10) // every frame before the marker is in it
    expect(c.settled.at(-1)).toBe(9)
    expect(c.deliver({ seq: 11, ops: put('live') })).toEqual(['live'])
  })

  it('takes live writes while it waits for a snapshot, which then replaces them', () => {
    const c = whole()
    expect(c.deliver({ seq: 9, ops: put('live') })).toEqual(['live'])
    expect(c.s.whole!.cursor).toBeUndefined()
    expect(c.settled).toEqual([9])
    expect(c.deliver({ seq: 9, ops: put('live'), ref: 1, ...loaded })).toEqual(['live'])
    expect(c.s.whole!.cursor).toBe(9)
  })

  it('drops the reply to an ask it has replaced', () => {
    const c = whole()
    c.s.want() // the collection started over
    c.s.subscribe()
    expect(c.deliver({ seq: 4, ops: put('old'), ref: 1, ...loaded })).toBeNull()
    expect(c.s.whole!.cursor).toBeUndefined()
    expect(c.deliver({ seq: 5, ops: put('own'), ref: 2, ...loaded })).toEqual(['own'])
  })

  it('takes the snapshot a room pushes at connect, and then ignores the reply to its own ask', () => {
    const c = whole()
    expect(c.deliver({ seq: 4, ops: put('a'), ...loaded })).toEqual(['a'])
    expect(c.deliver({ seq: 5, ops: put('b') })).toEqual(['b'])
    expect(c.deliver({ seq: 5, ops: put('a'), ref: 1, ...loaded })).toBeNull()
    expect(c.s.whole!.cursor).toBe(5)
  })

  it('stays current from other channels once answered, and only then', () => {
    const c = whole()
    c.elsewhere(3)
    expect(c.s.whole!.cursor).toBeUndefined()
    c.deliver({ seq: 4, ref: 1, ...loaded })
    c.elsewhere(50)
    c.elsewhere(49)
    expect(c.s.whole!.cursor).toBe(50)
  })

  it('takes nothing once nobody wants it', () => {
    const c = whole()
    c.deliver({ seq: 4, ref: 1, ...loaded })
    c.s.forget()
    expect(c.deliver({ seq: 5, ops: put('a') })).toBeNull()
    expect(c.deliver({ seq: 6, ...loaded })).toBeNull()
    expect(c.s.dial()).toEqual([])
  })
})

describe('slice scopes', () => {
  // a channel subscribed to these slices, each answered at `seq`
  function sliced(slices: (string | null)[], seq = 3) {
    const c = channel('thread')
    for (const slice of slices) {
      c.s.acquire([slice])
      c.deliver({ seq, ref: c.last().ref, ...loaded, ...(slice === null ? {} : { slice }) })
    }
    return c
  }

  it('subscribes once per slice, however many queries want it', () => {
    const c = channel('thread')
    c.s.acquire(['A'])
    c.s.acquire(['A', 'B'])
    expect(c.frames).toEqual([
      { subscribe: 'c', slice: 'A', ref: 1 },
      { subscribe: 'c', slice: 'B', ref: 2 },
    ])
  })

  it('resolves a load once its own ready reply has applied', async () => {
    const c = channel('thread')
    const load = c.s.acquire(['A']) as Promise<void>
    const done = vi.fn()
    void load.then(done)
    c.s.acquire(['B'])
    c.deliver({ seq: 3, slice: 'B', ref: 2, ...loaded })
    await flush()
    expect(done).not.toHaveBeenCalled()
    c.deliver({ seq: 3, slice: 'A', ref: 1, ...loaded })
    await load
    expect(c.s.acquire(['A'])).toBe(true)
  })

  it('unsubscribes when the last query lets go, and resubscribes from that seq', async () => {
    const c = sliced(['A'])
    c.s.acquire(['A'])
    c.s.release(['A'])
    await flush()
    expect(c.frames).toHaveLength(1) // still held once
    c.elsewhere(9)
    c.s.release(['A'])
    await flush()
    expect(c.last()).toEqual({ unsubscribe: 'c', slice: 'A' })
    expect(c.deliver({ seq: 10, ops: put('a', 'A') })).toEqual([])
    c.s.acquire(['A'])
    expect(c.last()).toEqual({ subscribe: 'c', slice: 'A', since: 9, ref: any })
  })

  it('costs no round trip when a release and an acquire land in the same turn', async () => {
    const c = sliced(['A'])
    c.s.release(['A'])
    c.s.acquire(['A']) // TanStack's reload of a subset after a truncate
    await flush()
    expect(c.frames).toHaveLength(1)
  })

  it('keeps the cursor of a slice released before its reply arrived', async () => {
    const c = sliced(['A'])
    c.s.release(['A'])
    await flush()
    c.s.acquire(['A']) // asks from 3
    c.elsewhere(9)
    c.s.release(['A']) // and leaves before the reply
    await flush()
    c.s.acquire(['A'])
    expect(c.last()).toEqual({ subscribe: 'c', slice: 'A', since: 3, ref: any })
  })

  it('forgets released cursors when the whole channel resets', async () => {
    const c = sliced([null, 'A'])
    c.s.release(['A'])
    await flush()
    c.deliver({ seq: 8, ...loaded })
    c.s.acquire(['A'])
    expect(c.last()).toEqual({ subscribe: 'c', slice: 'A', ref: any })
  })

  it('asks again for every scope on a new socket, each from its own cursor', () => {
    const c = sliced(['A'])
    c.elsewhere(12)
    c.s.acquire(['B'])
    c.frames.length = 0
    c.s.subscribe()
    expect(c.frames).toEqual([
      { subscribe: 'c', slice: 'A', since: 12, ref: any },
      { subscribe: 'c', slice: 'B', ref: any },
    ])
  })

  it('hands on a row of a subscribed slice, or any row while it holds the whole channel', () => {
    const c = sliced(['7'])
    expect(c.deliver({ seq: 4, ops: [...put('a', 7), ...put('b', '7'), ...put('c', 8)] })).toEqual(['a', 'b'])
    const all = sliced([null])
    expect(all.deliver({ seq: 4, ops: put('c', 8) })).toEqual(['c'])
  })

  it('does not let a whole-channel replay take back a row its own slice has moved on from', () => {
    const c = sliced([null, 'A'])
    c.s.subscribe() // the whole channel is ref 3, the slice ref 4, both from 3
    c.deliver({ seq: 9, ops: put('a', 'A'), slice: 'A', ref: 4 })
    c.deliver({ seq: 9, ready: true, slice: 'A', ref: 4 })
    expect(c.deliver({ seq: 5, ops: [...put('a', 'A'), ...put('b', 'B')], ref: 3 })).toEqual(['b'])
    expect(c.deliver({ seq: 10, ops: put('a', 'A') })).toEqual(['a'])
  })

  it('leaves out a live row while the whole channel catches up, though its slice still waits for a snapshot', () => {
    const c = channel('thread')
    c.s.acquire([null]) // ref 1
    c.deliver({ seq: 3, ref: 1, ...loaded })
    c.s.subscribe() // ref 2, from 3
    c.s.acquire(['A']) // ref 3
    expect(c.deliver({ seq: 6, ops: put('a', 'A') })).toEqual([])
    expect(c.deliver({ seq: 5, ops: put('a', 'A'), ref: 2 })).toEqual(['a'])
    expect(c.deliver({ seq: 6, ops: put('a', 'A'), ref: 2 })).toEqual(['a'])
    c.deliver({ seq: 6, ready: true, ref: 2 })
    expect(c.deliver({ seq: 7, ops: put('a', 'A') })).toEqual(['a'])
  })

  describe('and settlement', () => {
    // subscribed to A, and to B again from seq 3 with the reply still to come
    function catchingUp() {
      const c = sliced(['A', 'B'])
      c.s.subscribe()
      c.deliver({ seq: 3, ready: true, slice: 'A', ref: c.last().ref! - 1 })
      c.settled.splice(1)
      return c
    }

    it('holds a write whose row was left out until the reply that carries it', () => {
      const c = catchingUp()
      expect(c.deliver({ seq: 6, ops: put('b', 'B') })).toEqual([])
      expect(c.settled).toEqual([3])
      c.deliver({ seq: 6, ops: put('b', 'B'), slice: 'B', ref: c.last().ref })
      expect(c.settled).toEqual([3])
      c.deliver({ seq: 6, ready: true, slice: 'B', ref: c.last().ref })
      expect(c.settled).toEqual([3, 6])
    })

    it('stops holding it when the collection is cleaned up', () => {
      const c = catchingUp()
      c.deliver({ seq: 6, ops: put('b', 'B') })
      c.s.dispose()
      expect(c.settled).toEqual([3, 6])
      const whole = channel()
      whole.s.want()
      whole.s.subscribe()
      whole.deliver({ seq: 3, ref: 1, ...loaded })
      whole.s.subscribe()
      whole.deliver({ seq: 6, ops: put('a') })
      expect(whole.settled).toEqual([3])
      whole.s.forget()
      expect(whole.settled).toEqual([3, 6])
    })

    it('stops holding it when the slice is let go', async () => {
      const c = catchingUp()
      c.deliver({ seq: 6, ops: put('b', 'B') })
      c.s.release(['B'])
      await flush()
      expect(c.settled).toEqual([3, 6])
    })

    it('holds a write through the reply to an ask the slice has replaced', async () => {
      const c = sliced(['A'])
      c.s.acquire(['B']) // ref 2
      c.s.release(['B'])
      await flush()
      c.s.acquire(['B']) // ref 3
      expect(c.deliver({ seq: 6, ops: put('b', 'B'), slice: 'B', ref: 2, ...loaded })).toBeNull()
      expect(c.settled).toEqual([3])
      c.deliver({ seq: 7, ops: put('b', 'B'), slice: 'B', ref: 3, ...loaded })
      expect(c.settled).toEqual([3, 7])
    })

    it('counts the reply to a slice nobody waits on now', async () => {
      const c = sliced(['A'])
      c.s.acquire(['B'])
      c.s.release(['B'])
      await flush()
      expect(c.deliver({ seq: 6, ops: put('b', 'B'), slice: 'B', ref: 2, ...loaded })).toBeNull()
      expect(c.settled).toEqual([3, 6])
    })
  })
})
