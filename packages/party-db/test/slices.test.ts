import { describe, it, expect } from 'vitest'
import { createCollection, createLiveQueryCollection, eq, type LoadSubsetOptions } from '@tanstack/db'
import { SyncClient } from '../src/client/sync-client.ts'
import type { SequencedBatch } from '../src/protocol.ts'
import { sliceTargets } from '../src/client/slices.ts'
import type { UpFrame } from '../src/protocol.ts'

// The IR a live query hands `loadSubset`, as plain data in the shape TanStack
// hands it: refs carry the column path with the alias already stripped. The
// end-to-end suite (test/integration/slices.test.ts) covers the query builder itself.
const ref = (path: string) => ({ type: 'ref', path: [path] })
class Value {
  type = 'val'
  constructor(public value: unknown) {}
}
class Func {
  type = 'func'
  constructor(
    public name: string,
    public args: unknown[],
  ) {}
}
const where = (expr: unknown) => expr as LoadSubsetOptions['where']

describe('sliceTargets reads the sliceBy equality out of a where', () => {
  const t = (expr: unknown) => sliceTargets(where(expr), 'thread_id')

  it('loads one slice for an equality, and several for inArray', () => {
    expect(t(new Func('eq', [ref('thread_id'), new Value('A')]))).toEqual(['A'])
    expect(t(new Func('in', [ref('thread_id'), new Value(['A', 'B', 'A'])]))).toEqual(['A', 'B'])
  })

  it('narrows through and, and unions through or', () => {
    expect(t(new Func('and', [new Func('eq', [ref('thread_id'), new Value('A')]), new Func('gt', [ref('n'), new Value(3)])]))).toEqual(['A'])
    expect(t(new Func('or', [new Func('eq', [ref('thread_id'), new Value('A')]), new Func('eq', [ref('thread_id'), new Value(7)])]))).toEqual(['A', 7])
  })

  it('loads the whole channel when nothing narrows it', () => {
    expect(t(undefined)).toEqual([null])
    expect(t(new Func('gt', [ref('n'), new Value(3)]))).toEqual([null])
    expect(t(new Func('eq', [ref('author'), new Value('A')]))).toEqual([null])
    expect(t(new Func('or', [new Func('eq', [ref('thread_id'), new Value('A')]), new Func('gt', [ref('n'), new Value(3)])]))).toEqual([null])
    expect(t(new Func('not', [new Func('eq', [ref('thread_id'), new Value('A')])]))).toEqual([null])
    expect(t(new Func('eq', [new Func('lower', [ref('thread_id')]), new Value('a')]))).toEqual([null])
  })

  it('loads nothing for an and that no slice can satisfy', () => {
    expect(t(new Func('and', [new Func('eq', [ref('thread_id'), new Value('A')]), new Func('eq', [ref('thread_id'), new Value('B')])]))).toEqual([])
  })
})

// TanStack reloads every loaded subset after a truncate by unloading and loading
// it again. `release` waits a microtask so that pair costs no frames; this pins
// that TanStack's reload lands inside that microtask.
describe('a whole-channel reset on a real sliced collection', () => {
  it('sends no unsubscribe or subscribe for the slices it reloads', async () => {
    const frames: UpFrame[] = []
    let onBatch: (b: SequencedBatch) => void = () => {}
    const client = new SyncClient({
      subscribe: (l) => ((onBatch = l), () => {}),
      send: async () => ({ accepted: [] }),
      sendFrame: (f) => void frames.push(f),
    })
    const comments = createCollection<{ id: string; thread_id: string }>({
      id: 'comments-reset',
      getKey: (r) => r.id,
      syncMode: 'on-demand',
      sync: { sync: (params) => client.registerSliced('comments', params as never, { key: 'id', column: 'thread_id', rows: () => [] }) },
    })
    const threadA = createLiveQueryCollection((q) => q.from({ c: comments }).where(({ c }) => eq(c.thread_id, 'A')))
    const loaded = threadA.preload()
    onBatch({ channel: 'comments', seq: 1, ops: [{ type: 'insert', value: { id: 'a1', thread_id: 'A' } }], ready: true, reset: true, slice: 'A' })
    await loaded
    expect(frames).toEqual([{ subscribe: 'comments', slice: 'A', ref: 1 }])

    onBatch({ channel: 'comments', seq: 2, ops: [], ready: true, reset: true })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(frames).toEqual([{ subscribe: 'comments', slice: 'A', ref: 1 }])
  })
})
