// An expression read rule on real Postgres. `PgAdapter` has no SQL lowering for a
// rule, so the snapshot reads the whole table and the in-memory predicate judges
// every row. A BIGINT owner arrives from node-pg as a string, which the predicate
// has to read as the number the rule's literals were converted to.

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import pg from 'pg'
import { z } from 'zod'
import { eq, inArray, or } from '@tanstack/db'
import { PgAdapter, type PgClient } from '../../src/server/pg-adapter.ts'
import { PartyDbCore } from '../../src/server/core.ts'
import { definePartyCollection } from '../../src/schema.ts'
import type { PartyDbConnection } from '../../src/server/slices.ts'
import type { SequencedBatch } from '../../src/protocol.ts'

const PG_URL = process.env.PG_URL

type Viewer = { uid: string | null; friends: string[] }
const posts = definePartyCollection({
  name: 'posts',
  key: 'id',
  schema: z.object({ id: z.string(), author_id: z.number(), visibility: z.string() }),
  access: {
    // TanStack types eq() by its first side; the rule converts the uid to the column's type
    read: (post, v: Viewer) => or(eq(post.visibility, 'public'), eq(post.author_id, v.uid as unknown as number), inArray(post.author_id, v.friends)),
  },
})

describe.skipIf(!PG_URL)('expression read rules on Postgres', () => {
  let client: pg.Client
  let core: PartyDbCore

  beforeAll(async () => {
    client = new pg.Client({ connectionString: PG_URL })
    await client.connect()
    await client.query('DROP TABLE IF EXISTS posts, _oplog')
    await client.query(`CREATE TABLE posts (id text PRIMARY KEY, author_id bigint NOT NULL, visibility text NOT NULL)`)
    await client.query(`INSERT INTO posts VALUES ('p7', 7, 'friends'), ('p8', 8, 'friends'), ('p9', 9, 'public')`)
    const pgc: PgClient = { query: (text, values) => client.query(text, values) as any }
    const graph: Record<string, string[]> = { '1': ['7'] }
    core = new PartyDbCore({
      collections: [posts],
      adapter: new PgAdapter(() => Promise.resolve(pgc), [posts]),
      broadcast: () => {},
      connections: () => [],
      loadViewer: () => ({ uid }) => ({ uid, friends: uid === null ? [] : (graph[uid] ?? []) }),
    })
    await core.init()
  })

  afterAll(async () => {
    await client?.query('DROP TABLE IF EXISTS posts, _oplog')
    await client?.end()
  })

  const snapshot = async (uid: string) => {
    const frames: SequencedBatch[] = []
    const conn: PartyDbConnection = {
      id: uid,
      send: (m) => frames.push(JSON.parse(m)),
      viewer: { uid, roles: [] },
      loadSubscriptions: () => null,
      saveSubscriptions: () => {},
    }
    await core.connect(conn, 'https://example.com/parties/main/room')
    return frames.flatMap((f) => f.ops.map((op) => (op.value as { id: string }).id)).sort()
  }

  it('admits a BIGINT author the viewer lists as a string friend', async () => {
    expect(await snapshot('1')).toEqual(['p7', 'p9'])
  })

  it("admits a BIGINT author by the viewer's own uid claim", async () => {
    expect(await snapshot('8')).toEqual(['p8', 'p9'])
  })
})
