import { describe, it, expect, vi } from 'vitest'
import { z } from 'zod'
import { PartyDbCore } from '../src/server/core.ts'
import { SqliteAdapter } from '../src/server/sqlite-adapter.ts'
import type { Viewer } from '../src/server/access.ts'
import { definePartyCollection } from '../src/schema.ts'
import type { SequencedBatch, WriteBatch } from '../src/protocol.ts'
import { memoryEngine } from './helpers/sql-engine.ts'

// The subscribes a connect carries in its URL (docs/architecture.md §8): each is
// answered on its own terms, and nothing else is sent.

const collections = [
  definePartyCollection<any>({ name: 'notes', key: 'id' }),
  definePartyCollection<any>({ name: 'mine', key: 'id', ownerColumn: 'owner' }),
  definePartyCollection<any>({ name: 'comments', key: 'id', schema: z.object({ id: z.string(), thread_id: z.string() }), sliceBy: 'thread_id' }),
]
const insert = (channel: string, id: string, extra = {}): WriteBatch[] => [{ channel, ops: [{ type: 'insert', value: { id, ...extra } }] }]

async function room(oplogRetention = 0) {
  const { engine, db } = memoryEngine()
  db.exec(`CREATE TABLE comments (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL)`)
  const adapter = new SqliteAdapter(engine, collections, { oplogRetention })
  const core = new PartyDbCore({ collections, adapter, broadcast: () => {} })
  await core.init()
  const reads = { snapshot: vi.spyOn(adapter, 'snapshot'), replaySince: vi.spyOn(adapter, 'replaySince') }
  const dial = async (query: Record<string, string>, viewer?: Viewer) => {
    const frames: SequencedBatch[] = []
    await core.connect((m) => frames.push(JSON.parse(m)), `https://example.com/?${new URLSearchParams(query)}`, viewer)
    return frames
  }
  return { core, reads, dial, ask: (frames: unknown, viewer?: Viewer) => dial({ subscribe: JSON.stringify(frames) }, viewer) }
}
// 'n1' and 'n2' are seqs 1 and 3; 'm1' and 'm2', ann's and bob's, are 2 and 4
async function filled(oplogRetention?: number) {
  const r = await room(oplogRetention)
  await r.core.commit(insert('notes', 'n1'))
  await r.core.commit(insert('mine', 'm1', { owner: 'ann' }))
  await r.core.commit(insert('notes', 'n2'))
  await r.core.commit(insert('mine', 'm2', { owner: 'bob' }))
  return r
}
const brief = (f: SequencedBatch) => [f.ref, f.channel, f.reset ? 'reset' : f.ready ? 'ready' : 'delta', f.seq, f.ops.map((op) => op.value.id).join()]

describe('a connect that carries subscribes', () => {
  it('answers each channel from its own cursor, through one read of the _oplog', async () => {
    const { core, ask, reads } = await filled()
    await core.commit(insert('notes', 'n3'))
    const frames = await ask([
      { subscribe: 'notes', since: 3, ref: 7 },
      { subscribe: 'mine', since: 1, ref: 8 },
    ])
    expect(frames.map(brief)).toEqual([
      [7, 'notes', 'delta', 5, 'n3'],
      [7, 'notes', 'ready', 5, ''],
      [8, 'mine', 'ready', 5, ''], // no row of theirs is for an anonymous viewer
    ])
    expect(reads.replaySince).toHaveBeenCalledTimes(1)
    expect(reads.snapshot).not.toHaveBeenCalled()
  })

  it('filters each reply for the viewer', async () => {
    const { ask } = await filled()
    const bob = { uid: 'bob' } as Viewer
    expect((await ask([{ subscribe: 'mine', since: 0, ref: 1 }], bob)).map(brief)).toEqual([
      [1, 'mine', 'delta', 4, 'm2'],
      [1, 'mine', 'ready', 4, ''],
    ])
    expect((await ask([{ subscribe: 'mine', ref: 1 }], bob)).map(brief)).toEqual([[1, 'mine', 'reset', 4, 'm2']])
  })

  it('ends in a ready marker at the client’s own cursor when it missed nothing', async () => {
    const { ask } = await filled()
    expect((await ask([{ subscribe: 'notes', since: 4, ref: 1 }])).map(brief)).toEqual([[1, 'notes', 'ready', 4, '']])
  })

  it('sends a snapshot to the channel past retention, and still a delta to the other', async () => {
    const { ask } = await filled(2) // holds seqs 3 and 4
    const frames = await ask([
      { subscribe: 'mine', since: 0, ref: 1 },
      { subscribe: 'notes', since: 2, ref: 2 },
    ])
    expect(frames.map(brief)).toEqual([
      [2, 'notes', 'delta', 3, 'n2'],
      [2, 'notes', 'ready', 4, ''],
      [1, 'mine', 'reset', 4, ''],
    ])
  })

  it('finds the oldest cursor it can replay from in a few reads, however many cursors there are', async () => {
    const { core, ask, reads } = await filled(8)
    for (let i = 5; i <= 72; i++) await core.commit(insert('notes', `n${i}`)) // holds seqs 65 to 72
    const cursors = Array.from({ length: 70 }, (_, since) => ({ subscribe: 'notes', since, ref: since }))
    const frames = await ask(cursors)
    const whole = new Set(frames.filter((f) => f.reset).map((f) => f.ref))
    expect(cursors.filter((c) => !whole.has(c.ref)).map((c) => c.since)).toEqual([64, 65, 66, 67, 68, 69])
    expect(reads.replaySince.mock.calls.length).toBeLessThanOrEqual(8)
    expect(reads.snapshot).toHaveBeenCalledTimes(1)
  })

  it('reads every table at once when every channel needs a snapshot', async () => {
    const { ask, reads } = await filled()
    const frames = await ask([
      { subscribe: 'notes', ref: 1 },
      { subscribe: 'mine', since: 'nonsense', ref: 2 },
    ])
    expect(frames.map((f) => [f.ref, f.reset])).toEqual([
      [1, true],
      [2, true],
    ])
    expect(reads.snapshot).toHaveBeenCalledTimes(1)
  })

  it('sends nothing for an empty list, a channel it does not serve, or a sliced one', async () => {
    const { ask } = await filled()
    expect(await ask([])).toEqual([])
    expect(await ask([{ subscribe: 'nope', ref: 1 }, { subscribe: 'comments', ref: 2 }, { unsubscribe: 'notes' }, 42, null])).toEqual([])
  })

  it('answers each of two asks for one channel, from one read', async () => {
    const { ask, reads } = await filled()
    const frames = await ask([
      { subscribe: 'notes', ref: 1 },
      { subscribe: 'notes', ref: 2 },
    ])
    expect(frames.map((f) => f.ref)).toEqual([1, 2])
    expect(reads.snapshot).toHaveBeenCalledTimes(1)
  })

  it('without readable subscribes gets every unsliced channel, as a connect without any does', async () => {
    const { dial } = await filled()
    const plain = await dial({})
    expect(plain.map((f) => [f.channel, f.reset])).toEqual([
      ['notes', true],
      ['mine', true],
    ])
    expect(await dial({ subscribe: '{not json' })).toEqual(plain)
    expect(await dial({ subscribe: '"notes"' })).toEqual(plain)
  })
})

describe('a subscribe frame for an unsliced channel', () => {
  it('with a usable since gets the delta, then a ready marker', async () => {
    const { core } = await filled()
    const frames: SequencedBatch[] = []
    await core.handleMessage((m) => frames.push(JSON.parse(m)), JSON.stringify({ subscribe: 'notes', since: 1, ref: 5 }))
    expect(frames.map(brief)).toEqual([
      [5, 'notes', 'delta', 3, 'n2'],
      [5, 'notes', 'ready', 3, ''],
    ])
  })
})
