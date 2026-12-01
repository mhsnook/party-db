// The edges docs/state-machines.md lists as open: cases no transition covers.
// Each test asserts the behavior we want and is marked `it.fails`: it passes while
// the edge is open, and fails the suite the day the edge is closed. When that
// happens, change it to `it`. Edge 3 is the intended re-auth path, pinned as
// passing in party-transport.test.ts instead.

import { describe, it, expect, vi } from 'vitest'
import { z } from 'zod'
import { createPartyDb } from '../src/client/party-db.ts'
import type { Transport } from '../src/client/sync-client.ts'
import { PartyDbCore } from '../src/server/core.ts'
import { SqliteAdapter } from '../src/server/sqlite-adapter.ts'
import { ANONYMOUS } from '../src/server/access.ts'
import { MAX_SUBSCRIPTIONS, type PartyDbConnection, type Subscription } from '../src/server/slices.ts'
import { definePartyCollection, type PartyCollection } from '../src/schema.ts'
import type { SequencedBatch, UpFrame, WriteBatch } from '../src/protocol.ts'
import { memoryEngine } from './helpers/sql-engine.ts'

type Row = { id: string }

const insert = (channel: string, id: string): WriteBatch[] => [{ channel, ops: [{ type: 'insert', value: { id } }] }]
const remove = (channel: string, id: string): WriteBatch[] => [{ channel, ops: [{ type: 'delete', value: { id } }] }]

// A real room and a real client, wired together in-process. The socket stays down
// after a hang-up until the test calls `dial`, the way PartySocket waits out its
// backoff. `boot` again is a room whose storage was wiped.
function loopback(collections: PartyCollection<any>[], oplogRetention = 0) {
  let core!: PartyDbCore
  const sockets = new Set<(message: string) => void>()
  let onBatch: (batch: SequencedBatch) => void = () => {}
  let since: () => unknown = () => undefined
  let current: ((message: string) => void) | null = null
  const openers = new Set<() => void>()
  const closers = new Set<(code: number) => void>()

  const hangUp = (code: number) => {
    if (current) sockets.delete(current)
    current = null
    closers.forEach((listener) => listener(code))
  }

  const transport: Transport = {
    subscribe: (cb, opts) => ((onBatch = cb), (since = opts?.since ?? since), () => {}),
    send: async (batches) => {
      const res = await core.handleWrite(new Request('https://example.com/parties/main/room', { method: 'POST', body: JSON.stringify(batches) }))
      if (!res.ok) throw new Error(`write refused: ${res.status}`)
      return res.json()
    },
    sendFrame: (frame) => {
      if (current) void core.handleMessage(current, JSON.stringify(frame))
    },
    isOpen: () => current !== null,
    onOpen: (listener) => (openers.add(listener), () => openers.delete(listener)),
    onClose: (listener) => (closers.add(listener), () => closers.delete(listener)),
    reconnect: () => hangUp(1000),
    close: () => hangUp(1000),
  }

  return {
    transport,
    boot: async () => {
      const { engine } = memoryEngine()
      core = new PartyDbCore({
        collections,
        adapter: new SqliteAdapter(engine, collections, { oplogRetention }),
        broadcast: (message) => sockets.forEach((send) => send(message)),
      })
      await core.init()
    },
    dial: async () => {
      const send = (message: string) => {
        if (current === send) onBatch(JSON.parse(message))
      }
      current = send
      sockets.add(send)
      openers.forEach((listener) => listener())
      const cursor = since()
      await core.connect(send, `https://example.com/parties/main/room${cursor === undefined ? '' : `?since=${cursor}`}`)
    },
    drop: () => hangUp(1006),
    write: (batches: WriteBatch[]) => core.commit(batches),
  }
}

const keysOf = (collection: { keys: () => Iterable<unknown> }) => [...collection.keys()].map(String).sort()

describe('edge 1: a cursor ahead of the room (#83)', () => {
  const todos = definePartyCollection<Row, 'todos'>({ name: 'todos', key: 'id' })

  async function connectedWithThreeRows() {
    const lb = loopback([todos])
    await lb.boot()
    const party = createPartyDb(lb.transport, [todos])
    await lb.dial()
    await party.db.todos.preload()
    for (const id of ['a', 'b', 'c']) await lb.write(insert('todos', id))
    expect(keysOf(party.db.todos)).toEqual(['a', 'b', 'c'])
    return { lb, party }
  }

  it('harness: an ordinary reconnect replays the delta', async () => {
    const { lb, party } = await connectedWithThreeRows()
    lb.drop()
    await lb.write(insert('todos', 'd'))
    await lb.dial()
    expect(keysOf(party.db.todos)).toEqual(['a', 'b', 'c', 'd'])
  })

  it.fails('reloads when the room restarted below the cursor', async () => {
    const { lb, party } = await connectedWithThreeRows()
    lb.drop()
    await lb.boot()
    await lb.write(insert('todos', 'z'))
    await lb.dial()
    expect(keysOf(party.db.todos)).toEqual(['z'])
  })

  it.fails('reloads when the restarted room has already written past the cursor', async () => {
    const { lb, party } = await connectedWithThreeRows()
    lb.drop()
    await lb.boot()
    for (const id of ['v1', 'v2', 'v3', 'v4', 'v5']) await lb.write(insert('todos', id))
    await lb.dial()
    expect(keysOf(party.db.todos)).toEqual(['v1', 'v2', 'v3', 'v4', 'v5'])
  })
})

describe('edge 2: a public snapshot: false collection across a gap (#79)', () => {
  const feed = definePartyCollection<Row, 'feed'>({ name: 'feed', key: 'id', snapshot: false })

  async function tailing(oplogRetention = 0) {
    const lb = loopback([feed], oplogRetention)
    await lb.boot()
    const party = createPartyDb(lb.transport, [feed])
    await lb.dial()
    await party.db.feed.preload()
    await lb.write(insert('feed', 'f1'))
    expect(keysOf(party.db.feed)).toEqual(['f1'])
    return { lb, party }
  }

  it('harness: the collection tails writes', async () => {
    const { lb, party } = await tailing()
    await lb.write(insert('feed', 'f2'))
    expect(keysOf(party.db.feed)).toEqual(['f1', 'f2'])
  })

  it.fails('does not keep a row the gap deleted after a stale-cursor reconnect', async () => {
    const { lb, party } = await tailing(2)
    lb.drop()
    await lb.write(remove('feed', 'f1'))
    await lb.write(insert('feed', 'g1'))
    await lb.write(insert('feed', 'g2'))
    await lb.dial()
    expect(keysOf(party.db.feed)).not.toContain('f1')
  })

  it.fails('receives a row written while a reset was redialing', async () => {
    const { lb, party } = await tailing()
    party.reset()
    await lb.write(insert('feed', 'f2'))
    await lb.dial()
    expect(keysOf(party.db.feed)).toEqual(['f1', 'f2'])
  })
})

// A room with one sliced and one unsliced channel, driven through the core with
// connections the test holds, as slices-core.test.ts does.
const comments = definePartyCollection({
  name: 'comments',
  key: 'id',
  schema: z.object({ id: z.string(), thread_id: z.string() }),
  sliceBy: 'thread_id',
})
const notes = definePartyCollection({ name: 'notes', key: 'id' })

type Socket = PartyDbConnection & { frames: SequencedBatch[]; slot: Subscription[] | null }

async function slicedRoom() {
  const { engine, db } = memoryEngine()
  db.exec(`CREATE TABLE comments (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL)`)
  const collections = [comments, notes]
  const adapter = new SqliteAdapter(engine, collections)
  const snapshot = vi.spyOn(adapter, 'snapshot')
  const sockets: Socket[] = []
  const core = new PartyDbCore({
    collections,
    adapter,
    broadcast: (message) => sockets.forEach((s) => s.send(message)),
    connections: () => sockets,
  })
  await core.init()
  return {
    snapshot,
    connect: async (id: string) => {
      const s: Socket = {
        id,
        viewer: ANONYMOUS,
        frames: [],
        slot: null,
        send: (message) => void s.frames.push(JSON.parse(message)),
        loadSubscriptions: () => s.slot,
        saveSubscriptions: (subscriptions) => void (s.slot = subscriptions),
      }
      sockets.push(s)
      await core.connect(s, 'https://example.com/parties/main/room')
      return s
    },
    frame: (s: Socket, frame: UpFrame) => core.handleMessage(s, JSON.stringify(frame)),
    write: (batches: WriteBatch[]) => core.commit(batches),
  }
}

describe('edge 4: a folded slice subscription (#86)', () => {
  it('harness: an unfolded socket stops getting a slice it unsubscribed', async () => {
    const r = await slicedRoom()
    const s = await r.connect('s')
    await r.frame(s, { subscribe: 'comments', slice: 't0' })
    await r.frame(s, { unsubscribe: 'comments', slice: 't0' })
    s.frames.length = 0
    await r.write([{ channel: 'comments', ops: [{ type: 'insert', value: { id: 'c1', thread_id: 't0' } }] }])
    expect(s.frames).toEqual([])
  })

  it.fails('stops sending the channel once the socket has unsubscribed every slice it folded', async () => {
    const r = await slicedRoom()
    const s = await r.connect('s')
    const threads = Array.from({ length: MAX_SUBSCRIPTIONS + 1 }, (_, i) => `t${i}`)
    for (const slice of threads) await r.frame(s, { subscribe: 'comments', slice })
    for (const slice of threads) await r.frame(s, { unsubscribe: 'comments', slice })
    s.frames.length = 0
    await r.write([{ channel: 'comments', ops: [{ type: 'insert', value: { id: 'c1', thread_id: 'elsewhere' } }] }])
    expect(s.frames).toEqual([])
  })
})

describe('edge 5: repeated re-register frames (#87)', () => {
  it('harness: one subscribe reads one snapshot', async () => {
    const r = await slicedRoom()
    const s = await r.connect('s')
    r.snapshot.mockClear()
    await r.frame(s, { subscribe: 'notes' })
    expect(r.snapshot).toHaveBeenCalledTimes(1)
  })

  it.fails('reads one snapshot for two subscribes to the same channel in flight on one socket', async () => {
    const r = await slicedRoom()
    const s = await r.connect('s')
    r.snapshot.mockClear()
    await Promise.all([r.frame(s, { subscribe: 'notes' }), r.frame(s, { subscribe: 'notes' })])
    expect(r.snapshot).toHaveBeenCalledTimes(1)
  })
})
