// The hidden-column checks on a real Postgres. Skips when PG_URL is unset.

import { afterAll, beforeAll, describe } from 'vitest'
import pg from 'pg'
import { PgAdapter, type PgClient } from '../../src/server/pg-adapter.ts'
import { describeHiddenColumn, PEOPLE_DDL } from '../helpers/hidden-column.ts'

const PG_URL = process.env.PG_URL

describe.skipIf(!PG_URL)('PgAdapter', () => {
  let client: pg.Client
  const pgClient: PgClient = { query: (text, values) => client.query(text, values) as any }

  beforeAll(async () => {
    client = new pg.Client({ connectionString: PG_URL })
    await client.connect()
  })
  afterAll(async () => {
    await client?.query('DROP TABLE IF EXISTS people, _oplog')
    await client?.end()
  })

  describeHiddenColumn('Postgres', async () => {
    await client.query('DROP TABLE IF EXISTS people, _oplog')
    await client.query(PEOPLE_DDL)
    return {
      adapter: (collections) => new PgAdapter(async () => pgClient, collections),
      oplog: async () => (await client.query(`SELECT ops FROM _oplog`)).rows,
      secrets: async () => (await client.query(`SELECT secret FROM people`)).rows.map((row) => row.secret),
    }
  })
})
