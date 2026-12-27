import { describe, beforeAll, afterAll } from 'vitest'
import pg from 'pg'
import { PgAdapter, type PgClient } from '../../src/server/pg-adapter.ts'
import { describeEpoch, epochCollections } from '../helpers/epoch.ts'

const PG_URL = process.env.PG_URL

describe.skipIf(!PG_URL)('PgAdapter (real Postgres)', () => {
  let client: pg.Client
  const pgc: PgClient = { query: (text, values) => client.query(text, values) as any }
  const drop = () => client.query('DROP TABLE IF EXISTS todos, _oplog')

  beforeAll(async () => {
    client = new pg.Client({ connectionString: PG_URL })
    await client.connect()
  })
  afterAll(async () => {
    await drop()
    await client.end()
  })

  describeEpoch('PgAdapter', {
    adapter: (oplogRetention) => new PgAdapter(() => Promise.resolve(pgc), epochCollections, { oplogRetention }),
    wipe: async () => {
      await drop()
      await client.query('CREATE TABLE todos (id text PRIMARY KEY)')
    },
    run: (sql) => client.query(sql),
  })
})
