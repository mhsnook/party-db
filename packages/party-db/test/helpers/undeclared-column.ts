// The checks behind "a column the schema leaves out never leaves the room", run by
// each lane against its own engine. The table has a `secret` column with a default,
// so every stored row holds it; the room's schema does not list it.

import { describe, it, expect } from 'vitest'
import { z } from 'zod'
import { PartyDbCore } from '../../src/server/core.ts'
import type { PersistenceAdapter } from '../../src/server/persistence.ts'
import { definePartyCollection, type PartyCollection } from '../../src/schema.ts'
import type { SequencedBatch, WriteAck, WriteEvent } from '../../src/protocol.ts'

export const PEOPLE_DDL = `CREATE TABLE people (id TEXT PRIMARY KEY, name TEXT NOT NULL, owner TEXT NOT NULL, secret TEXT NOT NULL DEFAULT 'hidden')`

const peopleSchema = z.object({ id: z.string(), name: z.string(), owner: z.string() })
const olderSchema = peopleSchema.extend({ secret: z.string().optional() })

const VIEWER = { uid: 'ann', roles: [] }

// What a lane supplies: a fresh, empty table, and the two ways into it.
export type PeopleStore = {
  adapter: (collections: PartyCollection<any>[]) => PersistenceAdapter
  oplog: () => Promise<unknown>
}

export function describeUndeclaredColumn(engine: string, open: () => Promise<PeopleStore>) {
  const shapes = {
    public: {},
    'owner-only': { ownerColumn: 'owner' },
    sliced: { sliceBy: 'owner' },
  } as const

  describe.each(Object.entries(shapes))(`${engine}: a column the schema leaves out, on a %s collection`, (shape, options) => {
    async function room(store: PeopleStore, schema: z.ZodType<any> = peopleSchema) {
      const collections = [definePartyCollection<any>({ name: 'people', key: 'id', schema, ...options })]
      const broadcasts: SequencedBatch[] = []
      const core = new PartyDbCore({
        collections,
        adapter: store.adapter(collections),
        broadcast: (message) => broadcasts.push(JSON.parse(message)),
        auth: () => async () => ({ claims: { sub: VIEWER.uid } }),
      })
      await core.init()

      const post = async (op: WriteEvent) => {
        broadcasts.length = 0
        const body = JSON.stringify([{ channel: 'people', ops: [op] }])
        const res = await core.handleWrite(new Request('https://example.com/', { method: 'POST', body }))
        expect(res.status).toBe(200)
        return { ack: (await res.json()) as WriteAck, broadcasts: [...broadcasts] }
      }
      // the rows a client loads: at connect, or by subscribing to its slice
      const load = async (since?: number) => {
        const frames: SequencedBatch[] = []
        const send = (message: string) => void frames.push(JSON.parse(message))
        if (shape === 'sliced') {
          await core.handleMessage(send, JSON.stringify({ subscribe: 'people', slice: VIEWER.uid, since }), VIEWER)
        } else {
          await core.connect(send, `https://example.com/${since === undefined ? '' : `?since=${since}`}`, VIEWER)
        }
        return frames.flatMap((frame) => frame.ops)
      }
      return { post, load }
    }

    const ann = { id: 'a', name: 'Ann', owner: 'ann' }

    it('is not in a write’s fan-out or answer', async () => {
      const { post } = await room(await open())
      const inserted = await post({ type: 'insert', value: ann })
      expect(inserted.broadcasts[0].ops[0].value).toEqual(ann)
      expect(inserted.ack.changed![0].ops[0].value).toEqual(ann)

      const updated = await post({ type: 'update', value: { id: 'a', name: 'Anna' } })
      expect(updated.broadcasts[0].ops[0].value).toEqual({ ...ann, name: 'Anna' })
      expect(JSON.stringify(updated)).not.toContain('secret')

      const deleted = await post({ type: 'delete', value: { ...ann, name: 'Anna' } })
      expect(deleted.broadcasts[0].ops[0].value).toEqual({ ...ann, name: 'Anna' })
      expect(JSON.stringify(deleted)).not.toContain('secret')
    })

    it('is not in a snapshot, a replay, or the _oplog', async () => {
      const store = await open()
      const { post, load } = await room(store)
      await post({ type: 'insert', value: ann })
      await post({ type: 'update', value: { id: 'a', name: 'Anna' } })
      expect(await load()).toEqual([{ type: 'insert', value: { ...ann, name: 'Anna' } }])
      const replayed = await load(0)
      expect(replayed).toHaveLength(2)
      expect(JSON.stringify(replayed)).not.toContain('secret')
      expect(JSON.stringify(await store.oplog())).not.toContain('secret')
    })

    it('is not replayed from entries logged while the schema still listed it', async () => {
      const store = await open()
      await (await room(store, olderSchema)).post({ type: 'insert', value: ann })
      expect(JSON.stringify(await store.oplog())).toContain('secret')
      const { load } = await room(store)
      expect(await load(0)).toEqual([{ type: 'insert', value: ann }])
    })
  })
}
