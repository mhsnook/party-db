// A column the table has and the schema leaves out never leaves the room. The
// shared checks run here on the node engines; the integration and Postgres lanes
// run them on the real ones.

import { describe, it, expect } from 'vitest'
import { z } from 'zod'
import { D1Adapter } from '../src/server/d1-adapter.ts'
import { SqliteAdapter } from '../src/server/sqlite-adapter.ts'
import { PartyDbCore } from '../src/server/core.ts'
import type { PersistenceAdapter } from '../src/server/persistence.ts'
import { definePartyCollection } from '../src/schema.ts'
import type { SequencedBatch } from '../src/protocol.ts'
import { FakeD1, asD1 } from './helpers/fake-d1.ts'
import { memoryEngine } from './helpers/sql-engine.ts'
import { describeUndeclaredColumn, PEOPLE_DDL } from './helpers/undeclared-column.ts'

describeUndeclaredColumn('SQLite', async () => {
  const { engine, db } = memoryEngine()
  db.exec(PEOPLE_DDL)
  return {
    adapter: (collections) => new SqliteAdapter(engine, collections),
    oplog: async () => db.prepare(`SELECT ops FROM _oplog`).all(),
  }
})

describeUndeclaredColumn('D1 stand-in', async () => {
  const fake = new FakeD1()
  fake.db.exec(PEOPLE_DDL)
  return {
    adapter: (collections) => new D1Adapter(asD1(fake), collections),
    oplog: async () => fake.rows(`SELECT ops FROM _oplog`),
  }
})

it('the adapters keep the key when the schema leaves it out', async () => {
  const collections = [definePartyCollection<any>({ name: 'people', key: 'id', schema: z.object({ name: z.string() }) })]
  const insert = `INSERT INTO people (id, name, owner) VALUES ('a', 'Ann', 'ann')`
  const { engine, db } = memoryEngine()
  const fake = new FakeD1()
  for (const target of [db, fake.db]) target.exec(`${PEOPLE_DDL}; ${insert}`)
  for (const adapter of [new SqliteAdapter(engine, collections), new D1Adapter(asD1(fake), collections)]) {
    await adapter.init()
    expect((await adapter.snapshot())[0].ops[0].value).toEqual({ id: 'a', name: 'Ann' })
  }
})

describe('the core filters columns whatever the adapter returns', () => {
  const row = { id: 'a', name: 'Ann', secret: 'hidden' }
  const batch: SequencedBatch = { channel: 'people', seq: 1, ops: [{ type: 'update', value: row, previousValue: row }] }
  const adapter: PersistenceAdapter = {
    init: () => {},
    write: async () => [batch],
    snapshot: async () => [{ ...batch, ready: true, reset: true }],
    replaySince: async () => [batch],
  }

  async function sentBy(schema?: z.ZodType<any>, key = 'id') {
    const frames: string[] = []
    const core = new PartyDbCore({
      collections: [definePartyCollection<any>({ name: 'people', key, schema })],
      adapter,
      broadcast: (message) => frames.push(message),
    })
    await core.connect((message) => frames.push(message), 'https://example.com/')
    await core.connect((message) => frames.push(message), 'https://example.com/?since=0')
    const committed = await core.commit([])
    return [...frames.map((frame) => JSON.parse(frame) as SequencedBatch), ...committed].map((b) => b.ops[0])
  }

  it('drops the column from rows and previous rows', async () => {
    const seen = { id: 'a', name: 'Ann' }
    const ops = await sentBy(z.object({ id: z.string(), name: z.string() }))
    expect(ops).toEqual(Array(4).fill({ type: 'update', value: seen, previousValue: seen }))
  })

  it('keeps the key when the schema leaves it out', async () => {
    const ops = await sentBy(z.object({ name: z.string() }))
    expect(ops.map((op) => op.value)).toEqual(Array(4).fill({ id: 'a', name: 'Ann' }))
  })

  it('starts with a field name that is not a SQL identifier', async () => {
    const ops = await sentBy(z.object({ id: z.string(), name: z.string(), 'first-name': z.string().optional() }))
    expect(ops.map((op) => op.value)).toEqual(Array(4).fill({ id: 'a', name: 'Ann' }))
  })

  it('sends a schema-less row whole', async () => {
    const ops = await sentBy(undefined)
    expect(ops.map((op) => op.value)).toEqual(Array(4).fill(row))
  })
})
