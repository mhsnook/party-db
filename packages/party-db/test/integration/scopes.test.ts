// The load a client asks for in its connect, end to end in workerd: the subscribes ride
// in the URL, a real Durable Object answers them before the socket opens, and a redial
// catches up from each collection's own cursor (docs/architecture.md §8).

import { env, runInDurableObject, SELF } from 'cloudflare:test'
import { describe, it, expect, vi } from 'vitest'
import { z } from 'zod'
import { createPartyDb } from '../../src/client/party-db.ts'
import type { Transport } from '../../src/client/sync-client.ts'
import { definePartyCollection } from '../../src/schema.ts'
import type { SequencedBatch, WriteAck } from '../../src/protocol.ts'
import { ids, insert, partyUrl, post, roomHeader } from './helpers.ts'

const todos = definePartyCollection({
  name: 'todos',
  key: 'id',
  schema: z.object({ id: z.string(), text: z.string(), done: z.boolean().optional(), rev: z.number().optional() }),
})

// `partyTransport`'s dial, over the test worker: partysocket can't reach `SELF`
function dialing(room: string) {
  let onBatch: (b: SequencedBatch) => void = () => {}
  let resume: Parameters<Transport['subscribe']>[1]
  let ws: WebSocket | undefined
  const openers = new Set<() => void>()
  const frames: SequencedBatch[] = []
  const transport: Transport = {
    subscribe: (cb, opts) => ((onBatch = cb), (resume = opts), () => {}),
    send: async (batches) => (await post(room, batches)).json() as Promise<WriteAck>,
    sendFrame: (frame) => ws!.send(JSON.stringify(frame)),
    isOpen: () => ws !== undefined,
    onOpen: (l) => (openers.add(l), () => openers.delete(l)),
  }
  const dial = async () => {
    const res = await SELF.fetch(partyUrl('main', room, { subscribe: JSON.stringify(resume!.subscribes!()) }), {
      headers: { Upgrade: 'websocket', ...roomHeader(room) },
    })
    ws = res.webSocket!
    openers.forEach((l) => l())
    ws.addEventListener('message', (e) => {
      const batch = JSON.parse(e.data as string) as SequencedBatch
      frames.push(batch)
      onBatch(batch)
    })
    ws.accept()
  }
  const drop = () => {
    ws!.close()
    ws = undefined
    frames.length = 0
  }
  return { transport, dial, drop, frames }
}

describe('a load asked for in the connect', () => {
  it('fills the collection, then redials for only what it missed', async () => {
    const room = 'scopes-delta'
    await post(room, insert('a', 'one'))
    const socket = dialing(room)
    const { db } = createPartyDb(socket.transport, [todos])
    const ready = db.todos.preload()
    await socket.dial()
    await ready
    expect(ids(db.todos)).toEqual(['a'])
    expect(socket.frames).toHaveLength(1) // one snapshot, not a push and an answer

    socket.drop()
    await post(room, insert('b', 'two'))
    await socket.dial()
    await vi.waitFor(() => expect(socket.frames.at(-1)?.ready).toBe(true))
    expect(socket.frames.map((f) => [f.reset, f.ops.map((op) => op.value.id)])).toEqual([
      [undefined, ['b']],
      [undefined, []],
    ])
    expect(ids(db.todos)).toEqual(['a', 'b'])

    // the socket is live after the replay, for a write of its own too
    const tx = db.todos.insert({ id: 'c', text: 'three' })
    await tx.isPersisted.promise
    expect(ids(db.todos)).toEqual(['a', 'b', 'c'])
    socket.drop()
  })

  it('reloads when the room no longer holds the cursor', async () => {
    const room = 'scopes-stale'
    await post(room, insert('a', 'one'))
    const socket = dialing(room)
    const { db } = createPartyDb(socket.transport, [todos])
    const ready = db.todos.preload()
    await socket.dial()
    await ready
    socket.drop()
    await post(room, [{ channel: 'todos', ops: [{ type: 'delete', value: { id: 'a' } }] }])
    for (let i = 1; i <= 55; i++) await post(room, insert(`r${i}`, 'x')) // retention is 50
    await socket.dial()
    await vi.waitFor(() => expect(db.todos.size).toBe(55))
    expect(db.todos.has('a')).toBe(false)
    expect(socket.frames.map((f) => f.reset)).toEqual([true])
    socket.drop()
  })

  it('reloads when the room lost its storage, though the new log has passed the cursor', async () => {
    const room = 'scopes-wiped'
    await post(room, insert('a', 'one'))
    const socket = dialing(room)
    const { db } = createPartyDb(socket.transport, [todos])
    const ready = db.todos.preload()
    await socket.dial()
    await ready
    socket.drop()

    const restarted = runInDurableObject(env.Main.get(env.Main.idFromName(room)), async (_room, state) => {
      await state.storage.deleteAll()
      state.abort('restart')
    })
    await expect(restarted).rejects.toThrow('restart')
    for (const id of ['b', 'c', 'd']) await post(room, insert(id, 'new'))

    await socket.dial()
    await vi.waitFor(() => expect(ids(db.todos)).toEqual(['b', 'c', 'd']))
    expect(socket.frames.map((f) => f.reset)).toEqual([true])
    socket.drop()
  })

  it('reloads after the restore step in docs/architecture.md §8b', async () => {
    const room = 'scopes-restored'
    await post(room, insert('a', 'one'))
    const socket = dialing(room)
    const { db } = createPartyDb(socket.transport, [todos])
    const ready = db.todos.preload()
    await socket.dial()
    await ready
    socket.drop()

    const restarted = runInDurableObject(env.Main.get(env.Main.idFromName(room)), async (_room, state) => {
      state.storage.sql.exec('DELETE FROM _oplog WHERE seq = 0')
      await state.storage.sync()
      state.abort('restart')
    })
    await expect(restarted).rejects.toThrow('restart')
    await post(room, insert('b', 'two'))

    await socket.dial()
    await vi.waitFor(() => expect(ids(db.todos)).toEqual(['a', 'b']))
    expect(socket.frames.map((f) => f.reset)).toEqual([true])
    socket.drop()
  })
})
