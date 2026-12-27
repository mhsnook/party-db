import { describe, it, expect } from 'vitest'
import { definePartyCollection } from '../../src/schema.ts'
import { z } from 'zod'
import type { PersistenceAdapter } from '../../src/server/persistence.ts'

// The `todos` table each store creates for these tests: (id TEXT PRIMARY KEY).
export const epochCollections = [definePartyCollection({ name: 'todos', key: 'id', schema: z.object({ id: z.string() }) })]

// What a store does for a room whose log can start over (docs/architecture.md §8).
// `adapter` opens one over the storage there is; `wipe` empties that storage.
export function describeEpoch(name: string, store: { adapter: (oplogRetention: number) => PersistenceAdapter; wipe: () => Promise<void>; run: (sql: string) => Promise<unknown> }) {
  const open = async (retention = 0) => {
    const adapter = store.adapter(retention)
    await adapter.init()
    return adapter
  }
  const write = async (adapter: PersistenceAdapter, id: string) => (await adapter.write([{ channel: 'todos', ops: [{ type: 'insert', value: { id } }] }]))[0]!.seq

  describe(`the epoch: ${name}`, () => {
    it('stays through restarts and compaction, and a wiped log gets a new one', async () => {
      await store.wipe()
      const adapter = await open(2)
      const epoch = adapter.epoch!()
      expect(epoch).toMatch(/^[0-9a-f]{8}$/)
      for (const id of ['a', 'b', 'c', 'd']) await write(adapter, id)
      expect((await open(2)).epoch!()).toBe(epoch)
      await store.wipe()
      expect((await open(2)).epoch!()).not.toBe(epoch)
    })

    it('leaves seqs, the replay floor and snapshots as they are without it', async () => {
      await store.wipe()
      const adapter = await open(2)
      expect(await adapter.replaySince(0)).toEqual([])
      expect((await adapter.snapshot())[0]).toMatchObject({ seq: 0, ops: [] })
      expect(await write(adapter, 'a')).toBe(1)
      for (const id of ['b', 'c', 'd']) await write(adapter, id)
      expect(await adapter.replaySince(1)).toBeNull() // seqs 1 and 2 were compacted
      expect((await adapter.replaySince(2))!.map((b) => b.seq)).toEqual([3, 4])
    })

    it('does not replay to a cursor past the newest seq', async () => {
      await store.wipe()
      const adapter = await open()
      await write(adapter, 'a')
      expect(await adapter.replaySince(1)).toEqual([])
      expect(await adapter.replaySince(2)).toBeNull()
    })

    it('changes when the reserved row is deleted, for a database restored from a backup', async () => {
      await store.wipe()
      const adapter = await open()
      await write(adapter, 'a')
      await store.run('DELETE FROM _oplog WHERE seq = 0')
      const restored = await open()
      expect(restored.epoch!()).not.toBe(adapter.epoch!())
      expect((await restored.replaySince(0))!.map((b) => b.seq)).toEqual([1])
    })
  })
}
