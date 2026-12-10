// The core's handling of expression read rules around the rule itself: which
// declarations it refuses to start with, how a failed `loadViewer` recovers, and
// what a `?since` reconnect reads. Which rows a rule admits is the parity oracle's
// job (read-rules.oracle.test.ts), and what a room sends each socket is the room
// oracle's (access-room.oracle.test.ts).

import { describe, it, expect, vi } from 'vitest'
import { z } from 'zod'
import { eq, or } from '@tanstack/db'
import { PartyDbCore, type LoadViewer } from '../src/server/core.ts'
import { SqliteAdapter } from '../src/server/sqlite-adapter.ts'
import { definePartyCollection, type PartyCollection } from '../src/schema.ts'
import type { PartyDbConnection } from '../src/server/slices.ts'
import type { SequencedBatch } from '../src/protocol.ts'
import { memoryEngine } from './helpers/sql-engine.ts'

const schema = z.object({ id: z.string(), author_id: z.string(), visibility: z.string() })
type Viewer = { uid: string | null }
const rule = (post: any, v: Viewer) => or(eq(post.visibility, 'public'), eq(post.author_id, v.uid))
const posts = definePartyCollection({ name: 'posts', key: 'id', schema, access: { read: rule } })
const notes = definePartyCollection({ name: 'notes', key: 'id', schema: z.object({ id: z.string() }) })

function room(collections: PartyCollection<any>[], loadViewer?: LoadViewer) {
  const { engine, db } = memoryEngine()
  db.exec(`CREATE TABLE posts (id TEXT PRIMARY KEY, author_id TEXT NOT NULL, visibility TEXT NOT NULL)`)
  db.exec(`CREATE TABLE notes (id TEXT PRIMARY KEY)`)
  db.exec(`INSERT INTO posts VALUES ('p1', 'alice', 'friends'), ('p2', 'bob', 'public')`)
  const adapter = new SqliteAdapter(engine, collections)
  const conns: PartyDbConnection[] = []
  const core = new PartyDbCore({ collections, adapter, broadcast: () => {}, connections: () => conns, loadViewer: () => loadViewer })
  const dial = async (uid: string, since?: number) => {
    const frames: SequencedBatch[] = []
    const conn: PartyDbConnection = {
      id: `${uid}-${conns.length}`,
      send: (m) => frames.push(JSON.parse(m)),
      viewer: { uid, roles: [] },
      loadSubscriptions: () => null,
      saveSubscriptions: () => {},
    }
    conns.push(conn)
    await core.connect(conn, `https://example.com/parties/main/room${since === undefined ? '' : `?since=${since}`}`)
    return frames
  }
  return { core, adapter, dial }
}

const ids = (frames: SequencedBatch[], channel = 'posts') =>
  frames.filter((f) => f.channel === channel).flatMap((f) => f.ops.map((op) => (op.value as { id: string }).id)).sort()

describe('expression read rules in the core', () => {
  it('refuses to start with an expression rule on a snapshot: false collection', async () => {
    const tailed = definePartyCollection({ name: 'posts', key: 'id', schema, snapshot: false, access: { read: rule } })
    await expect(room([tailed]).core.init()).rejects.toThrow(/snapshot: false with an expression read rule/)
  })

  it('refuses to start with an expression rule on a sliceBy collection', async () => {
    const sliced = definePartyCollection({ name: 'posts', key: 'id', schema, sliceBy: 'author_id', access: { read: rule } })
    await expect(room([sliced]).core.init()).rejects.toThrow(/sliceBy with an expression read rule/)
  })

  it('calls loadViewer again after a failed load, with no refreshViewer', async () => {
    const loader = vi.fn<LoadViewer>(({ uid }) => ({ uid }))
    loader.mockImplementationOnce(() => {
      throw new Error('friends service down')
    })
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { core, dial } = room([posts], loader)
    await core.init()
    expect(ids(await dial('alice'))).toEqual([])
    expect(ids(await dial('alice'))).toEqual(['p1', 'p2'])
    expect(loader).toHaveBeenCalledTimes(2)
    error.mockRestore()
  })

  it('reloads only the expression-rule channels on a ?since reconnect', async () => {
    const { core, adapter, dial } = room([posts, notes])
    await core.init()
    await core.commit([{ channel: 'notes', ops: [{ type: 'insert', value: { id: 'n1' } }] }])
    const snapshot = vi.spyOn(adapter, 'snapshot')
    const frames = await dial('alice', 0)
    expect(snapshot.mock.calls.map(([channel]) => channel)).toEqual(['posts'])
    expect(ids(frames)).toEqual(['p1', 'p2'])
    expect(ids(frames, 'notes')).toEqual(['n1'])
  })
})
