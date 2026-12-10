import { describe, expect, it } from 'vitest'
import { eq, inArray } from '@tanstack/db'
import { z } from 'zod'
import { compileRead } from '../src/server/read-rules.ts'
import { columnsOf } from '../src/server/columns.ts'

// The parity oracle judges rows SQLite resolved. Postgres resolves BIGINT and
// NUMERIC columns as strings, which the predicate has to read as numbers.
const columns = columnsOf(z.object({ id: z.string(), author_id: z.number() }))!

describe('compileRead on rows Postgres resolved', () => {
  it('reads a BIGINT column that arrives as a string as a number', () => {
    const rule = compileRead('posts', (post: any, v: { friends: string[] }) => inArray(post.author_id, v.friends), { friends: ['7'] }, columns)
    expect(rule.test({ id: 'a', author_id: '7' })).toBe(true)
    expect(rule.test({ id: 'b', author_id: '8' })).toBe(false)
    expect(rule.test({ id: 'c', author_id: 7n })).toBe(true)
  })

  it('leaves a value that is not a number to fail the comparison', () => {
    const rule = compileRead('posts', (post: any) => eq(post.author_id, 7), {}, columns)
    expect(rule.test({ id: 'a', author_id: 'seven' })).toBe(false)
    expect(rule.test({ id: 'b', author_id: null })).toBe(false)
  })
})
