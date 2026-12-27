// Which slices of a sliced channel a live query needs (docs/architecture.md §18).
//
// TanStack DB asks. A live query on an on-demand collection calls `loadSubset` with
// its `where`, and `unloadSubset` with the same options when it goes away;
// `sliceTargets` reads the `sliceBy` equality out of that `where`.

import { parseWhereExpression, type LoadSubsetOptions } from '@tanstack/db'
import { isSliceValue, subscriptionKey, type SliceValue } from '../protocol.ts'

// A subscription target: one slice value, or `null` for the whole channel.
export type SliceTarget = SliceValue | null

const ANY = Symbol('any slice')
type Targets = SliceValue[] | typeof ANY

// The slices a `where` can match. An equality or `inArray` on the `sliceBy` column
// narrows it; `and` intersects, `or` unions. Anything else constrains nothing, so
// the query loads the whole channel — over-fetching is always safe here, because
// the live query still filters the rows it shows.
export function sliceTargets(where: LoadSubsetOptions['where'], column: string): SliceTarget[] {
  const isColumn = (field: unknown) => Array.isArray(field) && field.length === 1 && field[0] === column
  const result = parseWhereExpression<Targets>(where, {
    handlers: {
      eq: (field: unknown, value: unknown) => (isColumn(field) && isSliceValue(value) ? [value] : ANY),
      in: (field: unknown, values: unknown) =>
        isColumn(field) && Array.isArray(values) && values.every(isSliceValue) ? (values as SliceValue[]) : ANY,
      and: (...parts: Targets[]) => {
        const narrowing = parts.filter((p): p is SliceValue[] => p !== ANY)
        if (!narrowing.length) return ANY
        return narrowing.reduce((acc, part) => {
          const keys = new Set(part.map(subscriptionKey))
          return acc.filter((v) => keys.has(subscriptionKey(v)))
        })
      },
      or: (...parts: Targets[]) => (parts.some((p) => p === ANY) ? ANY : (parts as SliceValue[][]).flat()),
    },
    onUnknownOperator: () => ANY,
  })
  if (result === null || result === ANY) return [null]
  const seen = new Map(result.map((v) => [subscriptionKey(v), v]))
  return [...seen.values()]
}
