// The undeclared-column checks on the real workerd D1.

import { env } from 'cloudflare:test'
import { D1Adapter } from '../../src/server/d1-adapter.ts'
import { describeUndeclaredColumn, PEOPLE_DDL } from '../helpers/undeclared-column.ts'

describeUndeclaredColumn('D1', async () => {
  await env.DB.exec(`DROP TABLE IF EXISTS people`)
  await env.DB.exec(`DROP TABLE IF EXISTS _oplog`)
  await env.DB.exec(PEOPLE_DDL)
  return {
    adapter: (collections) => new D1Adapter(env.DB, collections),
    oplog: async () => (await env.DB.prepare(`SELECT ops FROM _oplog`).all()).results,
  }
})
