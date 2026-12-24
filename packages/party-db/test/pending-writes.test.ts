import { describe, it, expect, vi, afterEach } from 'vitest'
import { createPartyDb } from '../src/client/party-db.ts'
import { definePartyCollection } from '../src/schema.ts'
import { TransportError, WriteError } from '../src/client/errors.ts'
import type { Transport } from '../src/client/sync-client.ts'
import type { WriteAck } from '../src/protocol.ts'

const todos = definePartyCollection<{ id: string; text: string }, 'todos'>({ name: 'todos', key: 'id' })

// A room whose POSTs stay open until the test answers them, oldest first. Nothing
// ever streams back, so a write that was answered never settles.
function heldRoom() {
  const posts: { resolve: (ack: WriteAck) => void; reject: (error: Error) => void }[] = []
  const transport: Transport = {
    subscribe: () => () => {},
    send: () => new Promise((resolve, reject) => posts.push({ resolve, reject })),
    reconnect: () => {},
  }
  const party = createPartyDb(transport, [todos], { settleTimeoutMs: Infinity })
  let seq = 0
  return {
    party,
    write: (id: string) => {
      const tx = party.db.todos.insert({ id, text: id })
      tx.isPersisted.promise.catch(() => {}) // a test that cares awaits it itself
      return tx
    },
    accept: () => posts.shift()!.resolve({ accepted: [{ channel: 'todos', seq: ++seq }] }),
    refuse: (error: Error) => posts.shift()!.reject(error),
  }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))
const settled = async (promise: Promise<unknown>) => {
  const done = vi.fn()
  void promise.then(done)
  await tick()
  return done.mock.calls.length === 1
}

describe('pendingWrites', () => {
  it('counts a write as soon as insert() returns, until the server answers it', async () => {
    const { party, write, accept } = heldRoom()
    expect(party.pendingWrites()).toBe(0)
    const tx = write('a')
    write('b')
    expect(party.pendingWrites()).toBe(2)

    accept()
    await tick()
    expect(party.pendingWrites()).toBe(1)
    // answered, but the row has not streamed back: pending is not settlement
    expect(tx.state).toBe('persisting')
  })

  it('stops counting a write the server refused, and one that never reached it', async () => {
    const { party, write, refuse } = heldRoom()
    write('a')
    write('b')
    refuse(new WriteError(409, { error: 'taken' }))
    refuse(new TransportError('offline'))
    await tick()
    expect(party.pendingWrites()).toBe(0)
  })

  it('counts a retry of a failed write as a new write', async () => {
    const { party, write, refuse, accept } = heldRoom()
    const first = write('a')
    refuse(new TransportError('offline'))
    await expect(first.isPersisted.promise).rejects.toBeInstanceOf(TransportError)
    expect(party.pendingWrites()).toBe(0)

    write('a')
    expect(party.pendingWrites()).toBe(1)
    accept()
    await party.whenIdle()
    expect(party.pendingWrites()).toBe(0)
  })

  it('keeps counting a write whose POST is still out after a reset or a close', async () => {
    const { party, write, accept } = heldRoom()
    write('a')
    party.reset()
    write('b')
    party.close()
    expect(party.pendingWrites()).toBe(2)
    accept()
    accept()
    await party.whenIdle()
    expect(party.pendingWrites()).toBe(0)
  })

  it('does not count a write refused before it is sent', async () => {
    const { party, write } = heldRoom()
    party.close()
    write('a')
    expect(party.pendingWrites()).toBe(0)
  })
})

describe('onPendingWrites', () => {
  it('reports every change until unsubscribed', async () => {
    const { party, write, accept } = heldRoom()
    const counts: number[] = []
    const off = party.onPendingWrites((count) => counts.push(count))
    write('a')
    write('b')
    accept()
    await tick()
    off()
    accept()
    await tick()
    expect(counts).toEqual([1, 2, 1])
  })

  it('a listener that throws fails neither the write nor the other listeners', async () => {
    const { party, write } = heldRoom()
    const thrown: (() => void)[] = []
    vi.spyOn(globalThis, 'queueMicrotask').mockImplementation((fn) => void thrown.push(fn))
    const seen = vi.fn()
    party.onPendingWrites(() => {
      throw new Error('listener bug')
    })
    party.onPendingWrites(seen)
    const tx = write('a')
    vi.restoreAllMocks()

    expect(seen).toHaveBeenCalledWith(1)
    expect(tx.state).toBe('persisting')
    // still surfaced, on its own tick
    expect(thrown).toHaveLength(1)
    expect(thrown[0]).toThrow('listener bug')
  })
})

describe('whenIdle', () => {
  it('resolves at once with nothing pending', async () => {
    const { party } = heldRoom()
    expect(await settled(party.whenIdle())).toBe(true)
  })

  it('waits for every write sent so far, whether it commits or fails', async () => {
    const { party, write, accept, refuse } = heldRoom()
    write('a')
    write('b')
    const idle = party.whenIdle()
    accept()
    expect(await settled(idle)).toBe(false)
    refuse(new TransportError('offline'))
    expect(await settled(idle)).toBe(true)
  })

  it('does not wait for a write sent after the call', async () => {
    const { party, write, accept } = heldRoom()
    write('a')
    const idle = party.whenIdle()
    write('b')
    accept()
    expect(await settled(idle)).toBe(true)
    expect(party.pendingWrites()).toBe(1)
  })
})

describe('guardUnload', () => {
  // the page's own listeners, so a test can close the tab
  function fakePage() {
    const page = new EventTarget()
    const add = vi.fn(page.addEventListener.bind(page))
    vi.stubGlobal('document', {})
    vi.stubGlobal('addEventListener', add)
    vi.stubGlobal('removeEventListener', page.removeEventListener.bind(page))
    // whether the browser would ask before closing
    const asks = () => !page.dispatchEvent(new Event('beforeunload', { cancelable: true }))
    return { asks, add }
  }
  afterEach(() => vi.unstubAllGlobals())

  it('asks only while a write is pending, and holds no listener otherwise', async () => {
    const { asks, add } = fakePage()
    const { party, write, accept } = heldRoom()
    party.guardUnload()
    expect(add).not.toHaveBeenCalled()

    write('a')
    expect(asks()).toBe(true)
    accept()
    await party.whenIdle()
    expect(asks()).toBe(false)
  })

  it('covers a write already pending when it is called, and stops when told to', () => {
    const { asks } = fakePage()
    const { party, write } = heldRoom()
    write('a')
    const stop = party.guardUnload()
    expect(asks()).toBe(true)
    stop()
    expect(asks()).toBe(false)
    write('b')
    expect(asks()).toBe(false)
  })

  it('lets go once the last write of a closed client is answered', async () => {
    const { asks } = fakePage()
    const { party, write, accept } = heldRoom()
    party.guardUnload()
    write('a')
    party.close()
    expect(asks()).toBe(true)
    accept()
    await party.whenIdle()
    expect(asks()).toBe(false)
  })

  it('does nothing where there is no page', () => {
    const { party, write } = heldRoom()
    const stop = party.guardUnload()
    write('a')
    expect(stop).not.toThrow()
  })
})
