// A column the schema leaves out, or `serverOnly` names, never leaves the room. The
// shared checks run here on the node engines; the integration and Postgres lanes
// run them on the real ones.

import { describe, it, expect } from 'vitest'
import { z } from 'zod'
import { D1Adapter } from '../src/server/d1-adapter.ts'
import { SqliteAdapter } from '../src/server/sqlite-adapter.ts'
import { PartyDbCore } from '../src/server/core.ts'
import type { PersistenceAdapter } from '../src/server/persistence.ts'
import { definePartyCollection, type PartyCollection } from '../src/schema.ts'
import type { SequencedBatch } from '../src/protocol.ts'
import { FakeD1, asD1 } from './helpers/fake-d1.ts'
import { memoryEngine } from './helpers/sql-engine.ts'
import { describeHiddenColumn, PEOPLE_DDL } from './helpers/hidden-column.ts'

describeHiddenColumn('SQLite', async () => {
  const { engine, db } = memoryEngine()
  db.exec(PEOPLE_DDL)
  return {
    adapter: (collections) => new SqliteAdapter(engine, collections),
    oplog: async () => db.prepare(`SELECT ops FROM _oplog`).all(),
    secrets: async () => db.prepare(`SELECT secret FROM people`).all().map((row: any) => row.secret),
  }
})

describeHiddenColumn('D1 stand-in', async () => {
  const fake = new FakeD1()
  fake.db.exec(PEOPLE_DDL)
  return {
    adapter: (collections) => new D1Adapter(asD1(fake), collections),
    oplog: async () => fake.rows(`SELECT ops FROM _oplog`),
    secrets: async () => fake.rows(`SELECT secret FROM people`).map((row: any) => row.secret),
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

describe('a serverOnly declaration the room cannot run is refused at startup', () => {
  const schema = z.object({
    id: z.string(),
    owner: z.string().optional(),
    slice: z.string().optional(),
    note: z.string().optional(),
    label: z.string().nullish(),
    required: z.string(),
    nullable: z.string().nullable(),
    defaulted: z.string().default('x'),
    anything: z.any(),
    orUndefined: z.union([z.string(), z.undefined()]),
    exact: z.exactOptional(z.string()),
  })
  const start = (options: Partial<PartyCollection<any>>) => {
    const collections = [definePartyCollection<any>({ name: 'people', key: 'id', schema, ...options })]
    return new PartyDbCore({ collections, adapter: new SqliteAdapter(memoryEngine().engine, collections), broadcast: () => {} }).init()
  }

  it.each([
    ['an unknown column', { serverOnly: ['nope'] }, 'names "nope" in serverOnly, which its schema does not declare'],
    ['the key', { serverOnly: ['id'] }, 'it is the key'],
    ['the owner column', { serverOnly: ['owner'], ownerColumn: 'owner' }, 'it is the ownerColumn'],
    ['the slice column', { serverOnly: ['slice'], sliceBy: 'slice' }, 'it is the sliceBy'],
    ['a required column', { serverOnly: ['required'] }, 'make it optional'],
    ['a nullable column that is not optional', { serverOnly: ['nullable'] }, 'make it optional'],
    ['a column with a default', { serverOnly: ['defaulted'] }, 'with no default'],
    ['z.any(), whose key Zod requires', { serverOnly: ['anything'] }, 'make it optional'],
    ['a union with undefined, whose key Zod requires', { serverOnly: ['orUndefined'] }, 'make it optional'],
    ['no schema', { serverOnly: ['note'], schema: undefined }, 'needs a Zod object schema'],
  ])('%s', async (_, options, message) => {
    await expect(start(options)).rejects.toThrow(message)
  })

  it('and optional columns start', async () => {
    await expect(start({ serverOnly: ['note', 'label', 'exact'] })).resolves.toBeUndefined()
  })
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

  async function sentBy(schema?: z.ZodType<any>, options: Partial<PartyCollection<any>> = {}) {
    const frames: string[] = []
    const core = new PartyDbCore({
      collections: [definePartyCollection<any>({ name: 'people', key: 'id', schema, ...options })],
      adapter,
      broadcast: (message) => frames.push(message),
    })
    await core.connect((message) => frames.push(message), 'https://example.com/')
    await core.connect((message) => frames.push(message), 'https://example.com/?since=0')
    for (const frame of [{ subscribe: 'people' }, { subscribe: 'people', since: 0 }]) {
      await core.connect((message) => frames.push(message), `https://example.com/?subscribe=${encodeURIComponent(JSON.stringify([frame]))}`)
      await core.handleMessage((message) => frames.push(message), JSON.stringify(frame))
    }
    const committed = await core.commit([])
    return [...frames.map((frame) => JSON.parse(frame) as SequencedBatch), ...committed].flatMap((b) => b.ops)
  }

  it('drops the column from rows and previous rows', async () => {
    const seen = { id: 'a', name: 'Ann' }
    const ops = await sentBy(z.object({ id: z.string(), name: z.string() }))
    expect(ops).toEqual(Array(8).fill({ type: 'update', value: seen, previousValue: seen }))
  })

  it('drops a serverOnly column', async () => {
    const seen = { id: 'a', name: 'Ann' }
    const ops = await sentBy(z.object({ id: z.string(), name: z.string(), secret: z.string().optional() }), { serverOnly: ['secret'] })
    expect(ops).toEqual(Array(8).fill({ type: 'update', value: seen, previousValue: seen }))
  })

  it('keeps the key when the schema leaves it out', async () => {
    const ops = await sentBy(z.object({ name: z.string() }))
    expect(ops.map((op) => op.value)).toEqual(Array(8).fill({ id: 'a', name: 'Ann' }))
  })

  it('starts with a field name that is not a SQL identifier', async () => {
    const ops = await sentBy(z.object({ id: z.string(), name: z.string(), 'first-name': z.string().optional() }))
    expect(ops.map((op) => op.value)).toEqual(Array(8).fill({ id: 'a', name: 'Ann' }))
  })

  it('sends a schema-less row whole', async () => {
    const ops = await sentBy(undefined)
    expect(ops.map((op) => op.value)).toEqual(Array(8).fill(row))
  })
})
