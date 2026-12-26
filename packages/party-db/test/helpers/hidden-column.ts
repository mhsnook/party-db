// The checks behind "a hidden column never leaves the room", run by each lane against
// its own engine. The table has a `secret` column with a default, so every stored row
// holds it. The room hides it by leaving it out of the schema, or with `serverOnly`.

import { describe, it, expect } from 'vitest'
import { z } from 'zod'
import { PartyDbCore } from '../../src/server/core.ts'
import type { PersistenceAdapter } from '../../src/server/persistence.ts'
import { definePartyCollection, type PartyCollection } from '../../src/schema.ts'
import type { SequencedBatch, WriteAck, WriteEvent } from '../../src/protocol.ts'

export const PEOPLE_DDL = `CREATE TABLE people (id TEXT PRIMARY KEY, name TEXT NOT NULL, owner TEXT NOT NULL, secret TEXT NOT NULL DEFAULT 'hidden')`

const peopleSchema = z.object({ id: z.string(), name: z.string(), owner: z.string() })
const withSecret = peopleSchema.extend({ secret: z.string().optional() })

const hiding = {
  'the schema leaves out': { schema: peopleSchema },
  'serverOnly names': { schema: withSecret, serverOnly: ['secret'] },
}

const VIEWER = { uid: 'ann', roles: [] }

// What a lane supplies: a fresh, empty table, and the two ways into it.
export type PeopleStore = {
  adapter: (collections: PartyCollection<any>[]) => PersistenceAdapter
  oplog: () => Promise<unknown>
  secrets: () => Promise<string[]>
}

export function describeHiddenColumn(engine: string, open: () => Promise<PeopleStore>) {
  const shapes = {
    public: {},
    'owner-only': { ownerColumn: 'owner' },
    sliced: { sliceBy: 'owner' },
  } as const

  const cases = Object.entries(hiding).flatMap(([how, hidden]) =>
    Object.entries(shapes).map(([shape, options]) => ({ how, shape, hidden: { ...hidden, ...options }, shown: { schema: withSecret, ...options } })),
  )

  describe.each(cases)(`${engine}: a column $how, on a $shape collection`, ({ how, shape, hidden, shown }) => {
    async function room(store: PeopleStore, options: Partial<PartyCollection<any>> = hidden) {
      const collections = [definePartyCollection<any>({ name: 'people', key: 'id', ...options })]
      const broadcasts: SequencedBatch[] = []
      const core = new PartyDbCore({
        collections,
        adapter: store.adapter(collections),
        broadcast: (message) => broadcasts.push(JSON.parse(message)),
        auth: () => async () => ({ claims: { sub: VIEWER.uid } }),
      })
      await core.init()

      const send = (...ops: WriteEvent[]) => {
        const body = JSON.stringify([{ channel: 'people', ops }])
        return core.handleWrite(new Request('https://example.com/', { method: 'POST', body }))
      }
      const post = async (op: WriteEvent) => {
        broadcasts.length = 0
        const res = await send(op)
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
      const commit = (op: WriteEvent) => core.commit([{ channel: 'people', ops: [op] }])
      return { send, post, load, commit, broadcasts }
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

    it('is not replayed from entries logged while clients were still sent it', async () => {
      const store = await open()
      await (await room(store, shown)).post({ type: 'insert', value: ann })
      expect(JSON.stringify(await store.oplog())).toContain('secret')
      const { load } = await room(store)
      expect(await load(0)).toEqual([{ type: 'insert', value: ann }])
    })

    it('may be in the old row an op carries, and is neither sent nor logged', async () => {
      const store = await open()
      const { post, commit, broadcasts } = await room(store)
      const stale = { ...ann, secret: 'hidden' }
      await post({ type: 'insert', value: ann })
      const updated = await post({ type: 'update', value: { id: 'a', name: 'Anna' }, previousValue: stale })
      const deleted = await post({ type: 'delete', value: stale })
      await post({ type: 'insert', value: ann })
      const byHost = await commit({ type: 'delete', value: stale })
      expect(byHost[0].ops[0].type).toBe('delete')
      expect(JSON.stringify([updated, deleted, byHost, broadcasts, await store.oplog()])).not.toContain('secret')
    })

    if (how !== 'serverOnly names') return

    it('is written by commit(), and is not in its result, its fan-out or the _oplog', async () => {
      const store = await open()
      const { commit, broadcasts } = await room(store)
      const inserted = await commit({ type: 'insert', value: { ...ann, secret: 'one' } })
      expect(await store.secrets()).toEqual(['one'])
      expect(inserted[0].ops[0].value).toEqual(ann)

      const updated = await commit({ type: 'update', value: { id: 'a', secret: 'two' } })
      expect(await store.secrets()).toEqual(['two'])
      expect(updated[0].ops[0].value).toEqual(ann)

      expect(broadcasts.length).toBeGreaterThanOrEqual(2)
      expect(JSON.stringify([broadcasts, await store.oplog()])).not.toMatch(/secret|one|two/)
    })

    it('is refused in a client insert or update, and nothing is stored', async () => {
      const store = await open()
      const { send, commit } = await room(store)
      const refused = { error: 'only the server writes "secret" (channel: people)', channel: 'people' }
      const insert = await send({ type: 'insert', value: { ...ann, id: 'b' } }, { type: 'insert', value: { ...ann, secret: 'mine' } })
      expect([insert.status, await insert.json()]).toEqual([400, refused])
      expect(await store.secrets()).toEqual([])

      await commit({ type: 'insert', value: { ...ann, secret: 'one' } })
      const update = await send({ type: 'update', value: { id: 'a', secret: null } })
      expect([update.status, await update.json()]).toEqual([400, refused])
      expect(await store.secrets()).toEqual(['one'])
    })
  })
}
