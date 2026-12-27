// Delivery: what a client ends up holding, whatever order frames, writes and drops
// come in. A small first part of issue #74. Every case ends with the same four checks
// (`Client.check` in helpers/room-client.ts): convergence, order, settlement and reach.
//
// The clients are the real ones over a socket the test drives, so each interleaving
// is a named, repeatable case. The last block runs random schedules from fixed seeds;
// a failure prints its seed and its steps.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createPartyDb, partyTransport } from '../src/client/party-db.ts'
import { collections, FakePartySocket, flush, Room, type Channel, type Row } from './helpers/room.ts'
import { Client, EVERY_THREAD } from './helpers/room-client.ts'

vi.mock('partysocket', async () => ({ default: (await import('./helpers/room.ts')).FakePartySocket }))

async function settled(...clients: Client[]) {
  for (const client of clients) await client.quiet()
  for (const client of clients) expect(client.check()).toEqual([])
}

// a room with one row per channel, and one client that has loaded it all
async function loaded(opts: Parameters<typeof Room.open>[0] = {}, kind: ConstructorParameters<typeof Client>[2] = {}) {
  const room = await Room.open(opts)
  await room.write('notes', 'insert', { id: 'n0' })
  await room.write('mine', 'insert', { id: 'm0', owner: 'ann' })
  await room.write('comments', 'insert', { id: 'c0', thread_id: 'A' })
  const ann = new Client(room, 'ann', kind).openAll()
  ann.watch('A')
  await settled(ann)
  return { room, ann }
}

describe('a first connect', () => {
  it('loads what the viewer may read, and only the slices asked for', async () => {
    const { room, ann } = await loaded()
    await room.write('mine', 'insert', { id: 'm1', owner: 'bob' })
    await room.write('comments', 'insert', { id: 'c1', thread_id: 'B' })
    await room.write('feed', 'insert', { id: 'f1' })
    await settled(ann)
    expect([ann.ids('notes'), ann.ids('mine'), ann.ids('feed'), ann.ids('comments')]).toEqual([['n0'], ['m0'], ['f1'], ['c0']])
  })

  it('that drops partway through its load still loads every channel', async () => {
    const room = await Room.open()
    await room.write('notes', 'insert', { id: 'n0' })
    await room.write('mine', 'insert', { id: 'm0', owner: 'ann' })
    for (let kept = 1; kept <= 5; kept++) {
      const ann = new Client(room, 'ann').openAll()
      await ann.socket.dial()
      await ann.socket.pump()
      await ann.socket.deliver(kept)
      await ann.socket.drop()
      await settled(ann)
    }
  })

  it('survives a write that lands between the accept and the load', async () => {
    const room = await Room.open()
    const ann = new Client(room, 'ann').openAll()
    await ann.socket.accept()
    await room.write('notes', 'insert', { id: 'n1' })
    await room.write('feed', 'insert', { id: 'f1' })
    await ann.socket.serve()
    await settled(ann)
  })

  it('loads a collection that starts syncing long after the socket opened', async () => {
    const room = await Room.open()
    await room.write('notes', 'insert', { id: 'n0' })
    const ann = new Client(room, 'ann')
    await ann.quiet()
    await room.write('notes', 'insert', { id: 'n1' })
    await ann.quiet()
    ann.open('notes')
    // its rows are already here: no round trip before they show
    expect(ann.ids('notes')).toEqual(['n0', 'n1'])
    await settled(ann)
  })
})

describe('a reconnect', () => {
  it('replays the gap from a cursor the room still holds, and nothing when none was missed', async () => {
    const { room, ann } = await loaded()
    await ann.socket.drop()
    await settled(ann)
    await ann.socket.drop()
    await room.write('notes', 'delete', { id: 'n0' })
    await room.write('notes', 'insert', { id: 'n1' })
    await room.write('mine', 'update', { id: 'm0', owner: 'ann' })
    await room.write('comments', 'insert', { id: 'c1', thread_id: 'A' })
    await room.write('feed', 'insert', { id: 'f1' })
    await settled(ann)
    expect(ann.ids('feed')).toEqual(['f1'])
  })

  it('reloads from a cursor the room has compacted away', async () => {
    const { room, ann } = await loaded({ retention: 3 })
    await ann.socket.drop()
    await room.write('notes', 'delete', { id: 'n0' })
    await room.write('mine', 'delete', { id: 'm0', owner: 'ann' })
    await room.write('comments', 'delete', { id: 'c0', thread_id: 'A' })
    for (let i = 1; i <= 4; i++) await room.write('notes', 'insert', { id: `n${i}` })
    await settled(ann)
  })

  it('keeps no gap when a write reaches the new socket before the replay, and the socket then drops', async () => {
    const { room, ann } = await loaded()
    await ann.socket.drop()
    await room.write('notes', 'insert', { id: 'missed' })
    await ann.socket.accept()
    await room.write('notes', 'insert', { id: 'live' })
    await ann.socket.serve()
    await ann.socket.deliver(1) // the live row, ahead of the replay
    await ann.socket.drop()
    await settled(ann)
  })

  it('applies a write that overtook the replay once, and in order', async () => {
    const { room, ann } = await loaded()
    await ann.socket.drop()
    await room.write('notes', 'update', { id: 'n0' })
    await ann.socket.accept()
    await room.write('notes', 'insert', { id: 'live' })
    await room.write('notes', 'update', { id: 'n0' })
    await ann.socket.serve()
    await settled(ann)
  })

  it('that drops partway through a reload still reloads the channels it did not reach', async () => {
    const { room, ann } = await loaded({ retention: 2 })
    await ann.socket.drop()
    await room.write('notes', 'insert', { id: 'n1' })
    await room.write('mine', 'insert', { id: 'm1', owner: 'ann' })
    for (let i = 2; i <= 4; i++) await room.write('feed', 'insert', { id: `f${i}` })
    await ann.socket.dial()
    await ann.socket.pump()
    await ann.socket.deliver(1)
    await ann.socket.drop()
    await settled(ann)
  })

  it('needs no reload for a channel that stayed quiet while the room was busy', async () => {
    const { room, ann } = await loaded({ retention: 3 })
    for (let i = 1; i <= 8; i++) await room.write('notes', 'insert', { id: `n${i}` })
    await ann.quiet()
    await ann.socket.drop()
    const resets: string[] = []
    ann.socket.addEventListener('message', (e) => {
      const frame = JSON.parse(e.data)
      if (frame.reset) resets.push(frame.channel)
    })
    await settled(ann)
    expect(resets).toEqual([])
  })
})

describe('a collection that registers again', () => {
  it('loads its rows, and takes a write made while its load was on the way', async () => {
    const { room, ann } = await loaded()
    await ann.reopen('notes')
    await room.write('notes', 'insert', { id: 'before' })
    await ann.socket.pump()
    await room.write('notes', 'insert', { id: 'after' })
    await settled(ann)
    expect(ann.ids('notes')).toEqual(['after', 'before', 'n0'])
  })

  it('loads its rows when the socket drops before the answer', async () => {
    const { ann } = await loaded()
    await ann.reopen('notes')
    await ann.socket.pump()
    await ann.socket.drop()
    await settled(ann)
  })

  it('twice before the first answer is not ready until its own rows arrive', async () => {
    const { room, ann } = await loaded()
    await ann.socket.drop()
    await room.write('notes', 'insert', { id: 'n1' })
    await ann.socket.dial()
    await ann.socket.pump()
    await ann.reopen('notes')
    await ann.reopen('notes')
    await settled(ann)
    expect(ann.ids('notes')).toEqual(['n0', 'n1'])
  })
})

describe('a slice', () => {
  it('takes a write made while its load was on the way', async () => {
    const { room, ann } = await loaded()
    ann.watch('B')
    await room.write('comments', 'insert', { id: 'c1', thread_id: 'B' })
    await ann.socket.pump()
    await room.write('comments', 'insert', { id: 'c2', thread_id: 'B' })
    await settled(ann)
  })

  it('keeps no gap when the socket drops after the connect and before its replay', async () => {
    const { room, ann } = await loaded()
    await ann.socket.drop()
    await room.write('comments', 'insert', { id: 'missed', thread_id: 'A' })
    await room.write('notes', 'insert', { id: 'n1' })
    await ann.socket.dial()
    await ann.socket.deliver() // everything but the slice, whose subscribe is still going up
    await ann.socket.drop()
    await settled(ann)
  })

  it('reloading over a row the client is deleting does not bring the row back', async () => {
    const { room, ann } = await loaded({ retention: 2 })
    await ann.socket.drop()
    const write = ann.write('comments', 'delete', { id: 'c0', thread_id: 'A' })
    await flush() // committed, and waiting for the stream
    for (let i = 1; i <= 4; i++) await room.write('notes', 'insert', { id: `n${i}` })
    await settled(ann)
    expect(write.outcome).toBe('resolved')
    expect(ann.ids('comments')).toEqual([])
  })

  it('opened again after its last query left holds what it missed', async () => {
    const { room, ann } = await loaded()
    await ann.unwatch('A')
    await ann.quiet()
    await room.write('comments', 'insert', { id: 'c1', thread_id: 'A' })
    await room.write('comments', 'delete', { id: 'c0', thread_id: 'A' })
    ann.watch('A')
    await settled(ann)
  })
})

describe('a write', () => {
  it('settles on the row the stream brings back, and the row never leaves the screen', async () => {
    const { ann } = await loaded()
    const gone: string[] = []
    ann.party.db.notes.subscribeChanges((changes) => {
      for (const c of changes) if (c.type === 'delete') gone.push(String(c.key))
    })
    const write = ann.write('notes', 'insert', { id: 'w' })
    expect(ann.ids('notes')).toContain('w')
    await settled(ann)
    expect(write.outcome).toBe('resolved')
    expect(gone).toEqual([])
  })

  it('made while the socket was down settles on the reconnect, and its row never leaves the screen', async () => {
    const { room, ann } = await loaded()
    const gone: string[] = []
    ann.party.db.notes.subscribeChanges((changes) => {
      for (const c of changes) if (c.type === 'delete') gone.push(String(c.key))
    })
    await ann.socket.drop()
    const writes = [ann.write('notes', 'insert', { id: 'w' }), ann.write('mine', 'insert', { id: 'm1' }), ann.write('comments', 'insert', { id: 'c1', thread_id: 'A' })]
    await ann.socket.accept()
    await room.write('notes', 'insert', { id: 'later' })
    await settled(ann)
    expect(writes.map((w) => w.outcome)).toEqual(['resolved', 'resolved', 'resolved'])
    expect(gone).toEqual([])
  })

  it('made while the socket was down settles when the gap comes back as a reload', async () => {
    const { room, ann } = await loaded({ retention: 2 })
    await ann.socket.drop()
    const writes = [ann.write('notes', 'insert', { id: 'w' }), ann.write('feed', 'insert', { id: 'f' })]
    for (let i = 1; i <= 4; i++) await room.write('notes', 'insert', { id: `n${i}` })
    await settled(ann)
    expect(writes.map((w) => w.outcome)).toEqual(['resolved', 'resolved'])
  })
})

describe('a row that changes hands', () => {
  it('leaves the old owner and reaches the new one, live and across a reconnect', async () => {
    const { room, ann } = await loaded()
    const bob = new Client(room, 'bob').openAll()
    await settled(bob)
    await room.write('mine', 'update', { id: 'm0', owner: 'bob' })
    await settled(ann, bob)
    expect([ann.ids('mine'), bob.ids('mine')]).toEqual([[], ['m0']])
    await ann.socket.drop()
    await bob.socket.drop()
    await room.write('mine', 'update', { id: 'm0', owner: 'ann' })
    await settled(ann, bob)
    expect([ann.ids('mine'), bob.ids('mine')]).toEqual([['m0'], []])
  })
})

describe('a reset', () => {
  it('reloads every collection an identity can change, and sends nothing up the old socket', async () => {
    const { room, ann } = await loaded()
    ann.party.reset()
    expect(ann.socket.up).toEqual([])
    await room.write('notes', 'insert', { id: 'n1' })
    await room.write('comments', 'insert', { id: 'c1', thread_id: 'A' })
    await settled(ann)
  })

  it('leaves no gap in a public snapshot: false collection', async () => {
    const { room, ann } = await loaded()
    await room.write('feed', 'insert', { id: 'f1' })
    await ann.quiet()
    ann.party.reset()
    await room.write('feed', 'insert', { id: 'f2' })
    await settled(ann)
    expect(ann.ids('feed')).toEqual(['f1', 'f2'])
  })
})

describe.each([
  ['with only `subscribe` and `send`', { bare: true }],
  ['that dials with `since` alone', { older: true }],
])('a transport of an app’s own, %s', (_, kind) => {
  const openBare = async (opts: { retention?: number } = {}) => {
    const room = await Room.open(opts)
    await room.write('notes', 'insert', { id: 'n0' })
    await room.write('mine', 'insert', { id: 'm0', owner: 'ann' })
    return { room, ann: new Client(room, 'ann', kind).openAll() }
  }

  it('loads, tails, settles and replays', async () => {
    const { room, ann } = await openBare()
    await settled(ann)
    const write = ann.write('notes', 'insert', { id: 'w' })
    await room.write('mine', 'insert', { id: 'm1', owner: 'ann' })
    await settled(ann)
    expect(write.outcome).toBe('resolved')
    await ann.socket.drop()
    await room.write('notes', 'delete', { id: 'n0' })
    await room.write('feed', 'insert', { id: 'f1' })
    await settled(ann)
  })

  it('reloads from a cursor the room has compacted away', async () => {
    const { room, ann } = await openBare({ retention: 2 })
    await settled(ann)
    await ann.socket.drop()
    for (let i = 1; i <= 4; i++) await room.write('notes', 'insert', { id: `n${i}` })
    await settled(ann)
  })

  it('loads every channel after a drop partway through a load or a reload', async () => {
    const { room, ann } = await openBare({ retention: 2 })
    await ann.socket.dial()
    await ann.socket.deliver(1)
    await ann.socket.drop()
    await settled(ann)
    await ann.socket.drop()
    for (let i = 1; i <= 4; i++) await room.write('mine', 'insert', { id: `m${i}`, owner: 'ann' })
    await ann.socket.dial()
    await ann.socket.deliver(1)
    await ann.socket.drop()
    await settled(ann)
  })
})

describe('a transport that dials with `since` alone', () => {
  it('gets one snapshot of each collection, and its slices', async () => {
    const room = await Room.open()
    await room.write('comments', 'insert', { id: 'c0', thread_id: 'A' })
    const ann = new Client(room, 'ann', { older: true }).openAll()
    ann.watch('A')
    const frames: string[] = []
    ann.socket.addEventListener('message', (e) => frames.push(JSON.parse(e.data).channel))
    await settled(ann)
    expect(frames.sort()).toEqual(['comments', 'feed', 'mine', 'notes'])
    await ann.socket.drop()
    await room.write('comments', 'insert', { id: 'c1', thread_id: 'A' })
    await settled(ann)
  })

  it('loads a collection that started over between the dial and the open', async () => {
    const { room, ann } = await loaded({}, { older: true })
    await ann.socket.drop()
    await ann.socket.accept()
    await ann.reopen('notes')
    await ann.socket.serve()
    await room.write('notes', 'insert', { id: 'n1' })
    await settled(ann)
    expect(ann.ids('notes')).toEqual(['n0', 'n1'])
  })

  it('needs no message forwarding from its host to load and replay', async () => {
    const room = await Room.open({ routed: false, forwards: false })
    await room.write('notes', 'insert', { id: 'n0' })
    const ann = new Client(room, 'ann', { older: true }).openAll()
    await settled(ann)
    await ann.socket.drop()
    await room.write('notes', 'insert', { id: 'n1' })
    await settled(ann)
    await room.write('notes', 'insert', { id: 'n2' })
    await settled(ann)
  })
})

describe('two clients on one transport', () => {
  it('both load and catch up, a collection they share included', async () => {
    const room = await Room.open()
    await room.write('notes', 'insert', { id: 'n0' })
    const transport = partyTransport({ host: room.host, room: 'r', token: 'ann' })
    const socket = FakePartySocket.last
    const [one, two] = [createPartyDb(transport, [collections[0], collections[2]]), createPartyDb(transport, [collections[0], collections[1]])]
    const dbs = [one.db.notes, one.db.feed, two.db.notes, two.db.mine]
    const ready = Promise.all(dbs.map((c) => c.preload()))
    await socket.dial()
    await socket.deliver()
    await ready
    await socket.drop()
    await room.write('notes', 'insert', { id: 'n1' })
    await room.write('mine', 'insert', { id: 'm1', owner: 'ann' })
    await socket.dial()
    await socket.deliver()
    expect(dbs.map((c) => [...c.keys()])).toEqual([['n0', 'n1'], [], ['n0', 'n1'], ['m1']])
  })

  it('both load when the second is created while the socket is opening', async () => {
    const room = await Room.open()
    await room.write('notes', 'insert', { id: 'n0' })
    const transport = partyTransport({ host: room.host, room: 'r', token: 'ann' })
    const socket = FakePartySocket.last
    createPartyDb(transport, [collections[2]])
    await socket.accept()
    const { db } = createPartyDb(transport, [collections[0]])
    const ready = db.notes.preload()
    await socket.serve()
    await socket.pump()
    await socket.deliver()
    await ready
    expect([...db.notes.keys()]).toEqual(['n0'])
  })
})

describe('a room that lost its storage', () => {
  it('reloads every collection, a public one kept by a reset included', async () => {
    const { room, ann } = await loaded()
    await room.write('feed', 'insert', { id: 'f1' })
    await room.write('comments', 'insert', { id: 'c1', thread_id: 'A' })
    await settled(ann)
    await ann.socket.drop()
    await room.boot()
    // enough writes to pass every cursor the client holds
    for (let i = 1; i <= 12; i++) await room.write('notes', 'insert', { id: `v${i}` })
    ann.party.reset()
    await settled(ann)
    expect(ann.ids('notes')).toHaveLength(12)
    expect(ann.ids('feed')).toEqual([])
  })

  it('settles a write acknowledged before the loss, and waits for the stream on ones after it', async () => {
    const { room, ann } = await loaded()
    for (let i = 1; i <= 5; i++) await room.write('notes', 'insert', { id: `x${i}` })
    await settled(ann)
    const before = ann.write('notes', 'insert', { id: 'lost' })
    await flush()
    await ann.socket.drop()
    await room.boot()
    await ann.socket.dial()
    expect(before.outcome).toBeUndefined()
    await ann.socket.deliver()
    expect(before.outcome).toBe('resolved')
    expect(ann.ids('notes')).toEqual([])

    const after = ann.write('notes', 'insert', { id: 'kept' })
    await flush()
    expect(after.outcome).toBeUndefined() // its seq is below ones from the old log
    await settled(ann)
    expect(after.outcome).toBe('resolved')
    expect(ann.ids('notes')).toEqual(['kept'])
  })

  it('does not settle a write by its old cursors when the new room acknowledges it first', async () => {
    const { room, ann } = await loaded()
    for (let i = 1; i <= 5; i++) await room.write('notes', 'insert', { id: `x${i}` })
    await settled(ann)
    await ann.socket.drop()
    await room.boot()
    const write = ann.write('notes', 'insert', { id: 'early' })
    await flush()
    expect(write.outcome).toBeUndefined()
    await settled(ann)
    expect(write.outcome).toBe('resolved')
    expect(ann.ids('notes')).toEqual(['early'])
  })

  it('reloads every collection and slice when the sockets stay open', async () => {
    const { room, ann } = await loaded()
    await room.write('comments', 'insert', { id: 'c1', thread_id: 'A' })
    for (let i = 1; i <= 5; i++) await room.write('feed', 'insert', { id: `f${i}` })
    await settled(ann)
    await room.boot()
    const write = ann.write('notes', 'insert', { id: 'first' })
    await settled(ann)
    expect(write.outcome).toBe('resolved')
    expect(ann.ids('notes')).toEqual(['first'])
    expect(ann.ids('feed')).toEqual([])
    expect(ann.ids('comments')).toEqual([])
  })

  it('loads a slice whole when it was closed before the loss and opened after it', async () => {
    const { room, ann } = await loaded()
    for (let i = 1; i <= 5; i++) await room.write('notes', 'insert', { id: `x${i}` })
    await settled(ann)
    await ann.unwatch('A')
    await ann.socket.pump()
    await ann.socket.drop()
    await room.boot()
    for (let i = 1; i <= 12; i++) await room.write('comments', 'insert', { id: `v${i}`, thread_id: 'A' })
    await settled(ann)
    ann.watch('A')
    await settled(ann)
    expect(ann.ids('comments')).toHaveLength(12)
  })

  it('does not settle a write by an op held back before the loss', async () => {
    const { room, ann } = await loaded()
    await ann.socket.drop()
    for (let i = 1; i <= 5; i++) await room.write('notes', 'insert', { id: `x${i}` })
    await ann.socket.accept()
    await room.write('notes', 'insert', { id: 'live' }) // reaches the socket before its reply
    await ann.socket.serve()
    await ann.socket.deliver(1)
    await ann.socket.drop()
    await room.boot()
    await ann.socket.dial()
    await ann.socket.deliver(1) // the reply for `notes` alone
    const write = ann.write('notes', 'insert', { id: 'after' })
    await flush()
    expect(write.outcome).toBeUndefined()
    await settled(ann)
    expect(write.outcome).toBe('resolved')
  })

  it('reloads a client whose first reply after the loss was cut short', async () => {
    const { room, ann } = await loaded()
    await room.write('mine', 'insert', { id: 'm1', owner: 'ann' })
    await settled(ann)
    await ann.socket.drop()
    await room.boot()
    await room.write('mine', 'insert', { id: 'm2', owner: 'ann' })
    await ann.socket.dial()
    await ann.socket.deliver(1) // the reply for `notes` alone
    await ann.socket.drop()
    await settled(ann)
    expect(ann.ids('mine')).toEqual(['m2'])
  })
})

describe('a room restored from a backup, its epoch with it', () => {
  it('reloads a client past its newest entry, which then misses nothing the room writes', async () => {
    const { room, ann } = await loaded()
    await room.write('notes', 'insert', { id: 'kept' })
    const restore = room.backup()
    for (let i = 1; i <= 9; i++) await room.write('notes', 'insert', { id: `x${i}` })
    await settled(ann)
    await ann.socket.drop()
    restore()
    await settled(ann)
    expect(ann.ids('notes')).toEqual(['kept', 'n0'])
    await ann.socket.drop()
    await settled(ann)
    await ann.socket.drop()
    // past the seq the client had reached before the restore
    for (let i = 1; i <= 12; i++) await room.write('notes', 'insert', { id: `y${i}` })
    await settled(ann)
    expect(ann.ids('notes')).toHaveLength(14)
  })
})

describe('an insert over a row the client holds', () => {
  it('replaces it, as the room did', async () => {
    const { room, ann } = await loaded()
    await room.write('notes', 'insert', { id: 'n0', owner: 'zed' })
    await settled(ann)
    await room.write('notes', 'insert', { id: 'n0' })
    await settled(ann)
    expect(ann.party.db.notes.get('n0')).not.toHaveProperty('owner')
  })
})

describe('a composed host', () => {
  it('that never passes the core its messages keeps a restarted collection live', async () => {
    const room = await Room.open({ routed: false, forwards: false })
    const ann = new Client(room, 'ann').openAll()
    await settled(ann)
    await ann.reopen('notes')
    const write = ann.write('notes', 'insert', { id: 'own' })
    await flush()
    await room.write('notes', 'insert', { id: 'n1' })
    await ann.quiet()
    expect(ann.ids('notes')).toEqual(['n1', 'own'])
    expect(write.outcome).toBe('resolved')
  })

  it('that hands the core no connections serves every read shape', async () => {
    const { room, ann } = await loaded({ routed: false, retention: 4 })
    const bob = new Client(room, 'bob').openAll()
    bob.watch('B')
    await settled(bob)
    ann.write('comments', 'insert', { id: 'c1', thread_id: 'A' })
    await room.write('comments', 'insert', { id: 'c2', thread_id: 'B' })
    await ann.socket.drop()
    for (let i = 1; i <= 6; i++) await room.write('notes', 'insert', { id: `n${i}` })
    await settled(ann, bob)
  })

  it('that never passes the core its messages still loads and replays unsliced collections', async () => {
    const room = await Room.open({ routed: false, forwards: false, retention: 3 })
    await room.write('notes', 'insert', { id: 'n0' })
    const ann = new Client(room, 'ann').openAll()
    await settled(ann)
    await ann.socket.drop()
    await room.write('notes', 'insert', { id: 'n1' })
    await settled(ann)
    await ann.socket.drop()
    for (let i = 2; i <= 6; i++) await room.write('notes', 'insert', { id: `n${i}` })
    await settled(ann)
  })
})

// ---- random schedules ----

// mulberry32: a small seeded generator, so a seed always gives the same schedule
function randomFrom(seed: number) {
  let state = seed
  return (n: number) => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) % n
  }
}

const CHANNELS: Channel[] = ['notes', 'mine', 'feed', 'comments']
const THREADS = ['A', 'B']
const QUERIES = [...THREADS, EVERY_THREAD]
const USERS = ['ann', 'bob']

async function runSchedule(seed: number, routed: boolean) {
  const pick = randomFrom(seed)
  const of = <T>(items: readonly T[]) => items[pick(items.length)]!
  const steps: string[] = []
  const room = await Room.open({ retention: 6 + pick(8), routed })
  const clients = USERS.map((uid) => new Client(room, uid).openAll())
  let row = 0

  // one write by `writer`, or by the host: an insert, or a change to a row it can see
  const write = async (writer?: Client) => {
    const channel = of(CHANNELS)
    const query = writer ? of([...writer.threads.keys(), undefined]) : EVERY_THREAD
    const thread_id = query === EVERY_THREAD ? of(THREADS) : query
    if (channel === 'comments' && thread_id === undefined) return
    const extra = channel === 'comments' ? { thread_id } : channel === 'mine' ? { owner: writer?.uid ?? of(USERS) } : {}
    const known = writer
      ? [...(channel === 'comments' ? writer.threads.get(query!)! : (writer.party.db[channel] as any)).values()]
      : room.rows(channel).filter((r) => channel !== 'comments' || r.thread_id === thread_id)
    const type = known.length && pick(2) ? of(['update', 'delete'] as const) : 'insert'
    const held = type === 'insert' ? undefined : (of(known) as Row)
    const id = held?.id ?? `r${++row}`
    steps.push(`${writer?.uid ?? 'host'} ${type}s ${channel}/${id}`)
    if (!writer) return room.write(channel, type, { id, ...(channel === 'comments' && type === 'update' ? { thread_id } : extra) })
    writer.write(channel, type, { id, ...extra, ...(held?.thread_id && { thread_id: held.thread_id }) })
    // the POST commits before the next step, so revs rise in commit order
    await flush()
  }

  try {
    for (let i = 0; i < 60; i++) {
      const client = of(clients)
      const { socket, uid } = client
      const roll = pick(20)
      if (roll < 5) await write()
      else if (roll < 8) await write(client)
      else if (roll < 11) {
        if (!socket.isOpen || !socket.down.length) continue
        const n = 1 + pick(socket.down.length)
        steps.push(`${uid} takes ${n} of ${socket.down.length} frames`)
        await socket.deliver(n)
      } else if (roll < 13) {
        if (!socket.up.length) continue
        const n = 1 + pick(socket.up.length)
        steps.push(`the room takes ${n} of ${uid}'s ${socket.up.length} frames`)
        await socket.pump(n)
      } else if (roll < 16) {
        if (socket.isOpen) {
          if (pick(3)) continue
          steps.push(`${uid} drops`)
          await socket.drop()
        } else if (socket.readyState === socket.CONNECTING) {
          steps.push(`${uid} opens`)
          await socket.serve()
        } else {
          steps.push(`${uid} dials`)
          await socket.accept()
        }
      } else if (roll < 18) {
        const thread = of(QUERIES)
        steps.push(`${uid} ${client.threads.has(thread) ? 'leaves' : 'opens'} thread ${thread}`)
        if (client.threads.has(thread)) await client.unwatch(thread)
        else client.watch(thread)
      } else if (roll === 18) {
        const channel = of(['notes', 'mine', 'feed'] as const)
        steps.push(`${uid} reopens ${channel}`)
        await client.reopen(channel)
      } else {
        const what = pick(9)
        if (what < 3) {
          steps.push(`${uid} resets`)
          client.party.reset()
        } else if (what === 3) {
          // a hibernated room can wake over an empty log with its sockets still open
          const open = pick(2) === 0
          steps.push(`the room loses its storage, sockets ${open ? 'open' : 'closed'}`)
          if (!open) for (const c of clients) await c.socket.drop()
          await room.boot()
        }
      }
      const [broken] = clients.flatMap((c) => c.violations)
      if (broken) throw new Error(broken)
    }
    // a room that lost its storage under open sockets tells them with the next frame
    await room.write('notes', 'insert', { id: 'last' })
    for (const client of clients) await client.quiet()
    for (const client of clients) expect(client.check()).toEqual([])
  } catch (error) {
    throw new Error(`seed ${seed}${routed ? '' : ' (no connections)'}: ${(error as Error).message}\n  ${steps.join('\n  ')}`, { cause: error })
  }
}

const SEEDS = Array.from({ length: Number(process.env.DELIVERY_SEEDS ?? 40) }, (_, i) => i + 1)
const SCHEDULES_TIMEOUT = 1_000 * SEEDS.length

describe('random schedules', () => {
  // TanStack reports every live query a reset leaves on a replaced collection
  beforeEach(() => void vi.spyOn(console, 'error').mockImplementation(() => {}))
  afterEach(() => void vi.restoreAllMocks())

  it('keep every invariant', async () => {
    for (const seed of SEEDS) await runSchedule(seed, true)
  }, SCHEDULES_TIMEOUT)

  it('keep every invariant on a composed host that hands the core no connections', async () => {
    for (const seed of SEEDS) await runSchedule(seed, false)
  }, SCHEDULES_TIMEOUT)
})
