// Checks every claim test/postgres-equivalents.ts makes about Postgres, against a
// real Postgres (skips when PG_URL is unset, like every PG lane). party-db does not
// run here: this pins what the access oracles cite as Postgres's own answer.

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import pg from 'pg'
import { EQUIVALENTS, ROOM_FIXTURE, type PostgresAnswer } from '../postgres-equivalents.ts'

const PG_URL = process.env.PG_URL

describe.skipIf(!PG_URL)('the Postgres answers the access oracles cite', () => {
  let db: pg.Client

  beforeAll(async () => {
    db = new pg.Client({ connectionString: PG_URL })
    await db.connect()
    await db.query(`DROP SCHEMA IF EXISTS eq_room CASCADE`)
    await db.query(`DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'eq_reader') THEN CREATE ROLE eq_reader NOLOGIN; END IF; END $$`)
    await db.query(ROOM_FIXTURE)
    await db.query(`RESET search_path`)
  })

  afterAll(async () => {
    await db?.query(`DROP SCHEMA IF EXISTS eq_room CASCADE`)
    await db?.end()
  })

  // each claim runs in a transaction that rolls back, so none sees another's writes
  async function answer(sql: string, as: string | null | undefined, setup?: string): Promise<PostgresAnswer> {
    await db.query('BEGIN')
    try {
      if (setup) await db.query(setup)
      if (as !== undefined) {
        await db.query(`SET LOCAL search_path = eq_room`)
        await db.query(`SET LOCAL ROLE eq_reader`)
        if (as !== null) await db.query(`SELECT set_config('app.uid', $1, true)`, [as])
      }
      const results = await db.query(sql)
      const last = Array.isArray(results) ? results.at(-1)! : results
      return last.command === 'SELECT' ? { value: Object.values(last.rows[0] ?? {})[0] ?? null } : { rowCount: last.rowCount ?? 0 }
    } catch (e) {
      return { error: (e as { code?: string }).code ?? String(e) }
    } finally {
      await db.query('ROLLBACK')
    }
  }

  for (const claim of EQUIVALENTS.filter((c) => c.sql !== undefined)) {
    it(`${claim.oracle}: ${claim.postgres}`, async () => {
      expect(await answer(claim.sql!, claim.as, claim.setup)).toEqual(claim.answer)
    })
  }
})
