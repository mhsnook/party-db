import { describe, it, expect, vi } from 'vitest'
import { SyncClient, type Transport } from '../src/client/sync-client.ts'
import { ClosedError } from '../src/client/errors.ts'
import type { ChannelSink } from '../src/client/apply.ts'
import type { SequencedBatch } from '../src/protocol.ts'

// A transport whose down-stream we drive by hand: `push` delivers a batch as if
// it had arrived on the wire.
function fakeTransport() {
  let onBatch: ((b: SequencedBatch) => void) | undefined
  const send = vi.fn(async () => ({ accepted: [] as { channel: string; seq: number }[] }))
  const close = vi.fn()
  const sendFrame = vi.fn()
  const transport: Transport = {
    subscribe(cb) {
      onBatch = cb
      return () => {
        onBatch = undefined
      }
    },
    send,
    close,
    sendFrame,
  }
  return {
    transport,
    send,
    close,
    sendFrame,
    push: (b: SequencedBatch) => onBatch?.(b),
  }
}

function recorder() {
  const ops: unknown[] = []
  const markReady = vi.fn()
  const truncate = vi.fn()
  const sink: ChannelSink = {
    begin: () => {},
    write: (op) => void ops.push('value' in op ? op.value : op),
    commit: () => {},
    markReady,
    truncate,
  }
  return { sink, ops, markReady, truncate }
}

const seqBatch = (channel: string, seq: number, value: unknown): SequencedBatch => ({
  channel,
  seq,
  ops: [{ type: 'insert', value: value as Record<string, unknown> }],
})

const snapshotOf = (channel: string, seq: number, extra: Partial<SequencedBatch> = {}): SequencedBatch => ({
  channel,
  seq,
  ops: [],
  ready: true,
  reset: true,
  ...extra,
})

// The transport reads the client's cursor on every (re)connect as `?since`.
function cursorTransport() {
  let onBatch: (b: SequencedBatch) => void = () => {}
  let since: () => unknown = () => undefined
  const closers = new Set<(code: number) => void>()
  const transport: Transport = {
    subscribe: (cb, opts) => ((onBatch = cb), (since = opts?.since ?? since), () => {}),
    send: async () => ({ accepted: [] }),
    sendFrame: vi.fn(),
    onClose: (l) => (closers.add(l), () => closers.delete(l)),
  }
  return { transport, push: (b: unknown) => onBatch(b as SequencedBatch), since: () => since(), close: (code: number) => closers.forEach((l) => l(code)) }
}

describe('SyncClient cursor', () => {
  it('starts at a snapshot, then counts every frame: applied, buffered before a register, or dropped as unwanted', () => {
    const t = cursorTransport()
    const client = new SyncClient(t.transport)
    client.declareSliced('comments')
    expect(t.since()).toBeUndefined()
    t.push(seqBatch('todos', 1, { id: 'y' }))
    t.push(seqBatch('todos', 2, { id: 'z' })) // proves nothing about what came before it
    expect(t.since()).toBeUndefined()
    t.push(snapshotOf('todos', 2)) // buffered: nothing registered yet
    t.push(seqBatch('todos', 3, { id: 'a' }))
    expect(t.since()).toBe(3)
    t.push(seqBatch('comments', 5, { id: 'c', thread_id: 'A' })) // a sliced channel with no subscription
    expect(t.since()).toBe(5)
    client.register('todos', recorder().sink)
    t.push(seqBatch('todos', 6, { id: 'b' }))
    expect(t.since()).toBe(6)
  })

  it('never lowers on an out-of-order straggler, and ignores frames that are not batches (#48)', () => {
    const t = cursorTransport()
    const client = new SyncClient(t.transport)
    client.register('todos', recorder().sink)
    t.push(snapshotOf('todos', 7))
    t.push(seqBatch('todos', 3, { id: 'b' }))
    t.push({ type: 'cf_agent_stream', seq: 99 })
    expect(t.since()).toBe(7)
  })

  it('forgets the cursor on a changed-identity close, and keeps it across an ordinary drop', () => {
    const t = cursorTransport()
    const client = new SyncClient(t.transport)
    client.register('todos', recorder().sink)
    t.push(snapshotOf('todos', 7))
    t.close(1006)
    expect(t.since()).toBe(7)
    t.close(4001)
    expect(t.since()).toBeUndefined()
  })

  it('is as old as its oldest channel, and undefined while one has no snapshot', () => {
    const t = cursorTransport()
    const client = new SyncClient(t.transport)
    client.declare('todos')
    client.declare('lists')
    t.push(snapshotOf('todos', 4))
    expect(t.since()).toBeUndefined()
    t.push(snapshotOf('lists', 9))
    expect(t.since()).toBe(4)
    t.push(seqBatch('lists', 10, { id: 'l' })) // sent after both snapshots, so it dates both
    expect(t.since()).toBe(10)
  })
})

describe('SyncClient routing', () => {
  it('routes an incoming batch to the registered channel sink', () => {
    const t = fakeTransport()
    const client = new SyncClient(t.transport)
    const { sink, ops } = recorder()
    client.register('todos', sink)

    t.push(seqBatch('todos', 1, { id: 'a' }))
    expect(ops).toEqual([{ id: 'a' }])
  })

  it('ignores a batch for a channel with no sink (no throw), then never misroutes it', () => {
    const t = fakeTransport()
    const client = new SyncClient(t.transport)
    const { sink, ops } = recorder()
    client.register('todos', sink)

    expect(() => t.push(seqBatch('lists', 1, { id: 'x' }))).not.toThrow()
    expect(ops).toEqual([])
  })
})

describe('SyncClient pending buffer', () => {
  it('buffers batches that arrive before register, then flushes them in order on register', () => {
    const t = fakeTransport()
    const client = new SyncClient(t.transport)

    t.push(seqBatch('todos', 1, { id: 'a' }))
    t.push(seqBatch('todos', 2, { id: 'b' }))

    const { sink, ops } = recorder()
    client.register('todos', sink)
    expect(ops).toEqual([{ id: 'a' }, { id: 'b' }])
  })

  it('drops what it buffered when a snapshot replaces it', () => {
    const t = fakeTransport()
    const client = new SyncClient(t.transport)
    t.push(seqBatch('todos', 1, { id: 'a' }))
    t.push(snapshotOf('todos', 2, { ops: [{ type: 'insert', value: { id: 'b' } }] }))
    t.push(seqBatch('todos', 3, { id: 'c' }))
    const { sink, ops } = recorder()
    client.register('todos', sink)
    expect(ops).toEqual([{ id: 'b' }, { id: 'c' }])
  })

  it('drains the pending buffer so a re-register does not replay it', () => {
    const t = fakeTransport()
    const client = new SyncClient(t.transport)
    t.push(seqBatch('todos', 1, { id: 'a' }))

    const first = recorder()
    client.register('todos', first.sink)()  // register returns an unsubscribe; call it
    const second = recorder()
    client.register('todos', second.sink)
    expect(first.ops).toEqual([{ id: 'a' }])
    expect(second.ops).toEqual([]) // buffer already consumed by the first register
  })
})

describe('SyncClient drops frames that are not batches (issue #48)', () => {
  it('never buffers a frame with no channel, and keeps routing real ones', () => {
    const t = fakeTransport()
    const client = new SyncClient(t.transport)

    // a composed host sharing the socket can hand us frames of its own
    const foreign = [{ type: 'cf_agent_stream', id: 'x' }, { seq: 9, ops: [] }, { channel: 'todos', seq: 9 }, null]
    for (const frame of foreign) {
      expect(() => t.push(frame as unknown as SequencedBatch)).not.toThrow()
    }

    // nothing was buffered: registering later replays only real batches
    const { sink, ops } = recorder()
    client.register('todos', sink)
    expect(ops).toEqual([])

    t.push(seqBatch('todos', 1, { id: 'a' }))
    expect(ops).toEqual([{ id: 'a' }])
  })
})

describe('SyncClient waitForSeq settlement', () => {
  it('resolves once the awaited seq is applied on the stream', async () => {
    const t = fakeTransport()
    const client = new SyncClient(t.transport)
    client.register('todos', recorder().sink)

    let settled = false
    const p = client.waitForSeq('todos', 3).then(() => (settled = true))
    expect(settled).toBe(false)

    t.push(seqBatch('todos', 3, { id: 'a' }))
    await p
    expect(settled).toBe(true)
  })

  it('resolves immediately when the high-water mark already passed the seq', async () => {
    const t = fakeTransport()
    const client = new SyncClient(t.transport)
    client.register('todos', recorder().sink)
    t.push(seqBatch('todos', 5, { id: 'a' }))

    await expect(client.waitForSeq('todos', 3)).resolves.toBeUndefined()
  })

  it('resolves a waiter whose seq sits between applied seqs (high-water, not equality)', async () => {
    const t = fakeTransport()
    const client = new SyncClient(t.transport)
    client.register('todos', recorder().sink)

    const p = client.waitForSeq('todos', 4)
    t.push(seqBatch('todos', 5, { id: 'a' })) // jumps past 4
    await expect(p).resolves.toBeUndefined()
  })

  it('keeps the high-water mark monotonic when a lower seq arrives late', async () => {
    const t = fakeTransport()
    const client = new SyncClient(t.transport)
    client.register('todos', recorder().sink)
    t.push(seqBatch('todos', 5, { id: 'a' }))
    t.push(seqBatch('todos', 3, { id: 'b' })) // out-of-order straggler, must not lower the mark

    await expect(client.waitForSeq('todos', 5)).resolves.toBeUndefined()
  })

  it('tracks the high-water mark per channel independently', async () => {
    const t = fakeTransport()
    const client = new SyncClient(t.transport, { settleTimeoutMs: Infinity })
    client.register('todos', recorder().sink)
    client.register('lists', recorder().sink)
    t.push(seqBatch('todos', 9, { id: 'a' }))

    let listsSettled = false
    client.waitForSeq('lists', 2).then(() => (listsSettled = true))
    await Promise.resolve()
    expect(listsSettled).toBe(false) // todos' progress must not settle a lists write
  })

  it('tracks string (opaque) cursors instead of treating them as pre-settled', async () => {
    const t = fakeTransport()
    const client = new SyncClient(t.transport)
    client.register('todos', recorder().sink)

    let settled = false
    const p = client.waitForSeq('todos', 'lsn-b').then(() => (settled = true))
    await Promise.resolve()
    expect(settled).toBe(false) // not auto-resolved just because it's a string

    t.push({ channel: 'todos', seq: 'lsn-b', ops: [{ type: 'insert', value: { id: 'x' } }] })
    await p
    expect(settled).toBe(true)
  })
})

describe('SyncClient send + close', () => {
  it('forwards batches to the transport and returns the ack', async () => {
    const t = fakeTransport()
    t.send.mockResolvedValueOnce({ accepted: [{ channel: 'todos', seq: 1 }] })
    const client = new SyncClient(t.transport)

    const ack = await client.send([{ channel: 'todos', ops: [{ type: 'insert', value: { id: 'a' } }] }])
    expect(t.send).toHaveBeenCalledOnce()
    expect(ack.accepted).toEqual([{ channel: 'todos', seq: 1 }])
  })

  it('closes the transport once, however many times it is closed', () => {
    const t = fakeTransport()
    const client = new SyncClient(t.transport)
    client.close()
    client.close()
    expect(t.close).toHaveBeenCalledOnce()
  })

  it('closes a transport that has no close of its own', () => {
    const { close, ...noClose } = fakeTransport().transport as Required<Transport>
    expect(() => new SyncClient(noClose).close()).not.toThrow()
  })

  it('rejects a send after close with a ClosedError, without hitting the transport', async () => {
    const t = fakeTransport()
    const client = new SyncClient(t.transport)
    client.close()

    await expect(client.send([{ channel: 'todos', ops: [] }])).rejects.toBeInstanceOf(ClosedError)
    expect(t.send).not.toHaveBeenCalled()
  })

  it('rejects a waitForSeq after close instead of waiting out the settle timeout', async () => {
    const t = fakeTransport()
    const client = new SyncClient(t.transport)
    client.close()

    await expect(client.waitForSeq('todos', 1)).rejects.toBeInstanceOf(ClosedError)
  })

  it('rejects a waiter that was already in flight with the same ClosedError', async () => {
    const t = fakeTransport()
    const client = new SyncClient(t.transport)
    const pending = client.waitForSeq('todos', 1)
    client.close()

    // one cause, one class — however the write was timed against the close
    await expect(pending).rejects.toBeInstanceOf(ClosedError)
  })

  it('unsubscribes from the transport on close', () => {
    const t = fakeTransport()
    const client = new SyncClient(t.transport)
    client.register('todos', recorder().sink)
    client.close()

    const { sink, ops } = recorder()
    client.register('todos', sink)
    t.push(seqBatch('todos', 1, { id: 'a' }))
    expect(ops).toEqual([]) // stream detached, nothing routed
  })
})

// The re-register path: TanStack DB garbage-collects a collection when its last
// subscriber leaves, then restarts sync on the next access — a second `register`
// against an EMPTY collection. Nothing replays it, so the client asks the server
// for a fresh snapshot (issue #47).
describe('SyncClient re-register asks for a snapshot', () => {
  it('asks for nothing on a first register', () => {
    const t = fakeTransport()
    const client = new SyncClient(t.transport)
    client.register('todos', recorder().sink)
    expect(t.sendFrame).not.toHaveBeenCalled()
  })

  it('asks exactly once when a torn-down channel registers again', () => {
    const t = fakeTransport()
    const client = new SyncClient(t.transport)
    client.register('todos', recorder().sink)()
    client.register('todos', recorder().sink)

    expect(t.sendFrame).toHaveBeenCalledTimes(1)
    expect(t.sendFrame).toHaveBeenCalledWith({ subscribe: 'todos', ref: expect.any(Number) })
  })

  it('replays the reset snapshot into the fresh sink, truncate and ready included', () => {
    const t = fakeTransport()
    const client = new SyncClient(t.transport)
    const first = recorder()
    client.register('todos', first.sink)()

    const second = recorder()
    client.register('todos', second.sink)
    t.push({ channel: 'todos', seq: 4, ops: [{ type: 'insert', value: { id: 'a' } }], ready: true, reset: true })

    expect(second.ops).toEqual([{ id: 'a' }])
    expect(second.truncate).toHaveBeenCalledTimes(1)
    expect(second.markReady).toHaveBeenCalledTimes(1)
    // the reply is for the sink that asked: the collection GC dropped never sees it
    expect(first.ops).toEqual([])
  })

  it('drops what buffered while the sink was gone: the snapshot carries it', () => {
    const t = fakeTransport()
    const client = new SyncClient(t.transport)
    client.register('todos', recorder().sink)()
    t.push(seqBatch('todos', 2, { id: 'b' })) // streamed in with no sink to take it

    const second = recorder()
    client.register('todos', second.sink)
    expect(second.ops).toEqual([]) // not written, then truncated away microseconds later

    // the requested snapshot is what fills it, and it carries that row
    t.push({ channel: 'todos', seq: 2, ops: [{ type: 'insert', value: { id: 'b' } }], ready: true, reset: true })
    expect(second.ops).toEqual([{ id: 'b' }])
  })

  it('still replays the buffer for a transport that cannot ask', () => {
    const t = fakeTransport()
    const { sendFrame, ...bare } = t.transport
    const client = new SyncClient(bare)
    client.register('todos', recorder().sink)()
    t.push(seqBatch('todos', 2, { id: 'b' }))

    const second = recorder()
    client.register('todos', second.sink)
    expect(second.ops).toEqual([{ id: 'b' }]) // the only fill it will get
  })

  it('asks again on each later teardown, and never for a channel still registered', () => {
    const t = fakeTransport()
    const client = new SyncClient(t.transport)
    const cleanup = client.register('todos', recorder().sink)
    cleanup()
    cleanup() // idempotent: a second call is not a second teardown
    client.register('todos', recorder().sink)()
    client.register('todos', recorder().sink)
    expect(t.sendFrame.mock.calls).toEqual([
      [{ subscribe: 'todos', ref: expect.any(Number) }],
      [{ subscribe: 'todos', ref: expect.any(Number) }],
    ])
  })

  it("keeps the old behavior for a transport that can't request one", () => {
    const t = fakeTransport()
    const { sendFrame, ...bare } = t.transport
    const client = new SyncClient(bare)
    const { sink, ops } = recorder()
    client.register('todos', recorder().sink)()
    client.register('todos', sink)

    // still fed by whatever streams in next
    t.push(seqBatch('todos', 1, { id: 'a' }))
    expect(ops).toEqual([{ id: 'a' }])
  })

  it('lets a stale cleanup fire without unregistering the live sink', () => {
    const t = fakeTransport()
    const client = new SyncClient(t.transport)
    const staleCleanup = client.register('todos', recorder().sink)
    t.push(snapshotOf('todos', 1))
    const live = recorder()
    client.register('todos', live.sink) // TanStack re-synced before the old cleanup ran
    staleCleanup()
    // the live one starts empty, so it asks from nothing
    expect(t.sendFrame.mock.calls).toEqual([[{ subscribe: 'todos', ref: expect.any(Number) }]])
    t.push(snapshotOf('todos', 1, { ref: t.sendFrame.mock.calls[0]![0].ref }))

    t.push(seqBatch('todos', 1, { id: 'a' }))
    expect(live.ops).toEqual([{ id: 'a' }])
  })
})

describe('SyncClient sliced registration', () => {
  function openTransport() {
    const t = fakeTransport()
    let open = false
    const openers = new Set<() => void>()
    const transport: Transport = {
      ...t.transport,
      isOpen: () => open,
      onOpen: (l) => (openers.add(l), () => openers.delete(l)),
    }
    return { ...t, transport, open: () => ((open = true), openers.forEach((l) => l())), drop: () => void (open = false) }
  }

  it('holds subscribes until the socket opens, then sends each again on every reopen', () => {
    const t = openTransport()
    const client = new SyncClient(t.transport)
    const { loadSubset } = client.registerSliced('comments', recorder().sink, { key: 'id', column: 'thread_id', rows: () => [] })
    void loadSubset({ where: { type: 'func', name: 'eq', args: [{ type: 'ref', path: ['thread_id'] }, { type: 'val', value: 'A' }] } as any })
    expect(t.sendFrame).not.toHaveBeenCalled()

    t.open()
    expect(t.sendFrame.mock.calls).toEqual([[{ subscribe: 'comments', slice: 'A', ref: expect.any(Number) }]])
    t.push({ channel: 'comments', seq: 5, ops: [], ready: true, reset: true, slice: 'A' })

    t.drop()
    t.open()
    expect(t.sendFrame.mock.calls.at(-1)).toEqual([{ subscribe: 'comments', slice: 'A', since: 5, ref: expect.any(Number) }])
  })

  it('drops rows for slices it did not subscribe to', () => {
    const t = openTransport()
    t.open()
    const client = new SyncClient(t.transport)
    const { sink, ops } = recorder()
    const { loadSubset } = client.registerSliced('comments', sink, { key: 'id', column: 'thread_id', rows: () => [] })
    void loadSubset({ where: { type: 'func', name: 'eq', args: [{ type: 'ref', path: ['thread_id'] }, { type: 'val', value: 'A' }] } as any })
    t.push(snapshotOf('comments', 5, { slice: 'A' }))
    t.push({
      channel: 'comments',
      seq: 6,
      ops: [
        { type: 'insert', value: { id: 'a', thread_id: 'A' } },
        { type: 'insert', value: { id: 'b', thread_id: 'B' } },
      ],
    })
    expect(ops).toEqual([{ id: 'a', thread_id: 'A' }])
  })

  it('refuses a sliced collection on a transport that cannot send frames', () => {
    const { sendFrame, ...bare } = fakeTransport().transport
    const client = new SyncClient(bare)
    expect(() => client.registerSliced('comments', recorder().sink, { key: 'id', column: 'thread_id', rows: () => [] })).toThrow(/needs a transport with sendFrame/)
  })
})

describe('SyncClient and a sliced channel that has not registered', () => {
  it('drops its batches instead of buffering them for a register that may never come', () => {
    const t = fakeTransport()
    const client = new SyncClient(t.transport)
    client.declareSliced('comments')
    t.push({ channel: 'comments', seq: 1, ops: [{ type: 'insert', value: { id: 'a', thread_id: 'A' } }] })
    const { sink, ops } = recorder()
    client.registerSliced('comments', sink, { key: 'id', column: 'thread_id', rows: () => [] })
    expect(ops).toEqual([])
    expect((client as unknown as { pending: Map<string, unknown> }).pending.size).toBe(0)
  })
})

describe('SyncClient re-register while the socket is down', () => {
  function openTransport() {
    const t = fakeTransport()
    let open = false
    const openers = new Set<() => void>()
    let resume: Parameters<Transport['subscribe']>[1]
    const transport: Transport = {
      ...t.transport,
      subscribe: (cb, opts) => ((resume = opts), t.transport.subscribe(cb, opts)),
      isOpen: () => open,
      onOpen: (l) => (openers.add(l), () => openers.delete(l)),
    }
    return { ...t, transport, open: () => ((open = true), openers.forEach((l) => l())), drop: () => void (open = false), since: () => resume!.since!(), subscribes: () => resume!.subscribes!() }
  }

  it('asks for a channel that started over after the dial read its cursor', () => {
    const t = openTransport()
    const client = new SyncClient(t.transport)
    const cleanup = client.register('todos', recorder().sink)
    client.register('lists', recorder().sink)
    expect(t.since()).toBeUndefined()
    t.open()
    t.push(snapshotOf('todos', 3))
    t.push(snapshotOf('lists', 3))
    t.drop()

    expect(t.since()).toBe(3)
    cleanup()
    client.register('todos', recorder().sink) // re-registered while reconnecting
    expect(t.sendFrame).not.toHaveBeenCalled()
    t.open()
    expect(t.sendFrame.mock.calls).toEqual([[{ subscribe: 'todos', ref: expect.any(Number) }]])
  })

  it('asks again on the open on a transport with no isOpen, whose first ask was lost', () => {
    const t = openTransport()
    const { isOpen, ...transport } = t.transport
    const client = new SyncClient(transport)
    const cleanup = client.register('todos', recorder().sink)
    client.register('lists', recorder().sink)
    t.push(snapshotOf('todos', 3))
    t.push(snapshotOf('lists', 3))
    expect(t.since()).toBe(3)
    cleanup()
    client.register('todos', recorder().sink) // sent to a socket that is down
    t.open()
    expect(t.sendFrame).toHaveBeenCalledTimes(2)
  })

  it('dials with since when the subscribes are too long for the URL', () => {
    const t = openTransport()
    const client = new SyncClient(t.transport)
    const names = Array.from({ length: 60 }, (_, i) => `collection_${i}`)
    for (const name of names) client.register(name, recorder().sink)
    expect(t.subscribes()).toBeUndefined()
    expect(t.since()).toBeUndefined()
    t.open()
    for (const name of names) t.push(snapshotOf(name, 4))
    t.drop()
    expect(t.subscribes()).toBeUndefined()
    expect(t.since()).toBe(4)
    t.open()
    expect(t.sendFrame).not.toHaveBeenCalled()
  })

  it('takes the replay of a since dial after a dial with subscribes was cut short', async () => {
    const t = openTransport()
    const client = new SyncClient(t.transport)
    const { sink, ops } = recorder()
    client.register('todos', sink)
    t.subscribes()
    t.open()
    t.push(snapshotOf('todos', 4))
    t.drop()
    t.subscribes()
    t.open()
    t.push(seqBatch('todos', 6, { id: 'b' })) // overtook a reply that never came
    const settled = vi.fn()
    void client.waitForSeq('todos', 6).then(settled)
    t.drop()
    expect(t.since()).toBe(4)
    t.open()
    t.push(seqBatch('todos', 5, { id: 'a' }))
    await Promise.resolve()
    expect(settled).not.toHaveBeenCalled()
    t.push(seqBatch('todos', 6, { id: 'b' }))
    await vi.waitFor(() => expect(settled).toHaveBeenCalled())
    expect(ops).toEqual([{ id: 'a' }, { id: 'b' }])
  })

  it('resumes a since replay that was cut short from where it stopped, on every channel', () => {
    const t = openTransport()
    const client = new SyncClient(t.transport)
    for (const channel of ['todos', 'lists']) client.register(channel, recorder().sink)
    t.open()
    t.push(snapshotOf('todos', 0))
    t.push(snapshotOf('lists', 0))
    t.drop()
    // `todos` catches up past a row that came and went, and the socket drops
    const [todos] = t.subscribes()!
    t.open()
    t.push({ channel: 'todos', seq: 2, ops: [], ready: true, ref: todos!.ref })
    t.drop()
    expect(t.since()).toBe(0)
    t.open()
    t.push(seqBatch('todos', 1, { id: 'x' })) // the delete at 2 never arrives
    t.drop()
    expect(t.subscribes()!.map((f) => f.since)).toEqual([1, 1])
  })

  it('asks on the open when the dial read nothing from this client', () => {
    const t = openTransport()
    const client = new SyncClient(t.transport) // created while the socket was dialing
    client.register('todos', recorder().sink)
    t.open()
    expect(t.sendFrame.mock.calls).toEqual([[{ subscribe: 'todos', ref: expect.any(Number) }]])
  })

  it('never gives two clients the same ref, since they may share a transport', () => {
    const asks = [1, 2].map(() => {
      const t = openTransport()
      new SyncClient(t.transport).declare('todos')
      return t.subscribes()![0]!.ref
    })
    expect(asks[0]).not.toBe(asks[1])
  })

  it('leaves the reload to a dial that carries no cursor', () => {
    const t = openTransport()
    const client = new SyncClient(t.transport)
    client.register('todos', recorder().sink)()
    client.register('todos', recorder().sink)
    expect(t.since()).toBeUndefined()
    t.open()
    expect(t.sendFrame).not.toHaveBeenCalled()
  })

  it('carries a subscribe per channel in a dial that asks for them, and sends none on the open', () => {
    const t = openTransport()
    const client = new SyncClient(t.transport)
    client.register('todos', recorder().sink)
    client.register('lists', recorder().sink)
    const ref = expect.any(Number)
    const [todos, lists] = t.subscribes()!
    expect([todos, lists]).toEqual([
      { subscribe: 'todos', ref },
      { subscribe: 'lists', ref },
    ])
    t.open()
    expect(t.sendFrame).not.toHaveBeenCalled()
    t.push(snapshotOf('todos', 3, { ref: todos.ref }))

    t.drop()
    expect(t.subscribes()).toEqual([
      { subscribe: 'todos', since: 3, ref },
      { subscribe: 'lists', ref },
    ])
  })
})
