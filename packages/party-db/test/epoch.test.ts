import { describe, it, expect } from 'vitest'
import { parseSince, sinceFrom, type SequencedBatch } from '../src/protocol.ts'
import { PartyDbCore } from '../src/server/core.ts'
import { SqliteAdapter } from '../src/server/sqlite-adapter.ts'
import { D1Adapter } from '../src/server/d1-adapter.ts'
import { describeEpoch, epochCollections } from './helpers/epoch.ts'
import { FakeD1, asD1 } from './helpers/fake-d1.ts'
import { memoryEngine } from './helpers/sql-engine.ts'

const DDL = `CREATE TABLE todos (id TEXT PRIMARY KEY)`

let sqlite: ReturnType<typeof memoryEngine>
describeEpoch('SqliteAdapter', {
  adapter: (oplogRetention) => new SqliteAdapter(sqlite.engine, epochCollections, { oplogRetention }),
  wipe: async () => ((sqlite = memoryEngine()), sqlite.db.exec(DDL)),
  run: async (sql) => sqlite.db.exec(sql),
})

let d1: FakeD1
describeEpoch('D1Adapter', {
  adapter: (oplogRetention) => new D1Adapter(asD1(d1), epochCollections, { oplogRetention }),
  wipe: async () => ((d1 = new FakeD1()), void d1.db.exec(DDL)),
  run: async (sql) => d1.db.exec(sql),
})

describe('a since', () => {
  it('carries the epoch and the seq there and back', () => {
    expect(sinceFrom('ab12', 7)).toBe('ab12.7')
    expect(parseSince('ab12.7')).toEqual({ epoch: 'ab12', seq: 7 })
    expect(sinceFrom(undefined, 7)).toBe(7)
    expect(parseSince(7)).toEqual({ epoch: undefined, seq: 7 })
  })

  it('is null when it holds no whole seq', () => {
    for (const since of [null, undefined, '', 'NaN', '-1', 'ab12.', 'ab12.x', '0/16B374D8']) expect(parseSince(since)).toBeNull()
  })
})

describe('a room and the epoch in a client’s since', () => {
  async function room(epoch?: () => string) {
    const { engine, db } = memoryEngine()
    db.exec(DDL)
    const sqliteAdapter = new SqliteAdapter(engine, epochCollections)
    const adapter = Object.assign(Object.create(sqliteAdapter), { epoch })
    const core = new PartyDbCore({ collections: epochCollections, adapter, broadcast: () => {} })
    await core.init()
    await core.commit([{ channel: 'todos', ops: [{ type: 'insert', value: { id: 'a' } }] }])
    return async (query: string) => {
      const frames: SequencedBatch[] = []
      await core.connect((m) => frames.push(JSON.parse(m)), `https://example.com/?${query}`)
      return frames
    }
  }
  const subscribe = (since: unknown) => `subscribe=${encodeURIComponent(JSON.stringify([{ subscribe: 'todos', since }]))}`

  it('replays to its own epoch, and to a since that names none', async () => {
    const connect = await room(() => 'mine')
    for (const since of ['mine.0', '0']) {
      expect(await connect(`since=${since}`)).toMatchObject([{ seq: 1, epoch: 'mine', ops: [{ value: { id: 'a' } }] }])
      expect((await connect(subscribe(since))).map((b) => b.reset ?? false)).toEqual([false, false])
    }
  })

  it('sends a snapshot to any other', async () => {
    const connect = await room(() => 'mine')
    expect(await connect('since=other.1')).toMatchObject([{ reset: true, epoch: 'mine' }])
    expect(await connect(subscribe('other.1'))).toMatchObject([{ reset: true, epoch: 'mine' }])
  })

  it('sends a snapshot to a since past the newest entry, beside one it can replay', async () => {
    const connect = await room(() => 'mine')
    const frames = [0, 9].map((seq, ref) => ({ subscribe: 'todos', since: `mine.${seq}`, ref }))
    const replies = await connect(`subscribe=${encodeURIComponent(JSON.stringify(frames))}`)
    expect(replies.filter((b) => b.ref === 0).some((b) => b.reset)).toBe(false)
    expect(replies.filter((b) => b.ref === 1)).toMatchObject([{ seq: 1, reset: true, ops: [{ value: { id: 'a' } }] }])
  })

  it('names none on an adapter without one, and reloads a client that has one', async () => {
    const connect = await room()
    expect((await connect('since=0'))[0]).not.toHaveProperty('epoch')
    expect(await connect('since=other.1')).toMatchObject([{ reset: true }])
  })
})
