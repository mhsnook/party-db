// Every law test/postgres-equivalents.ts maps to Postgres is still a law its
// oracle checks, so a renamed law cannot leave the list describing nothing.

import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { EQUIVALENTS } from './postgres-equivalents.ts'

const SOURCES = {
  'read-rules-parity': readFileSync(new URL('./read-rules.oracle.test.ts', import.meta.url), 'utf8'),
  'access-room': readFileSync(new URL('./access-room.oracle.test.ts', import.meta.url), 'utf8'),
}

describe('the Postgres equivalents list', () => {
  for (const claim of EQUIVALENTS) {
    it(`names laws ${claim.oracle} checks: ${claim.law}`, () => {
      for (const law of claim.law.split(' / ')) expect(SOURCES[claim.oracle]).toContain(`'${law}'`)
    })
  }

  it('gives every Postgres answer it cites a statement to check it with', () => {
    expect(EQUIVALENTS.filter((c) => (c.sql === undefined) !== (c.answer === undefined))).toEqual([])
  })
})
