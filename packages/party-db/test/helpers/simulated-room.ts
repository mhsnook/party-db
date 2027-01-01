// Three real clients and one real room, over a network the history controls. Every
// frame waits in a queue until a `send` or `receive` action moves it, so a history can
// drop a socket with frames still in flight, or commit a write between any two of them.

import { createLiveQueryCollection, eq } from '@tanstack/db'
import { z } from 'zod'
import { createPartyDb } from '../../src/client/party-db.ts'
import type { Transport } from '../../src/client/sync-client.ts'
import type { SequencedBatch, UpFrame, WriteEvent } from '../../src/protocol.ts'
import { definePartyCollection, type VerbAccess } from '../../src/schema.ts'
import type { Audience } from '../../src/server/access.ts'
import { PartyDbCore } from '../../src/server/core.ts'
import type { PartyDbConnection, Subscription } from '../../src/server/slices.ts'
import { SqliteAdapter } from '../../src/server/sqlite-adapter.ts'
import { memoryEngine } from './sql-engine.ts'

declare const setImmediate: (fn: () => void) => void

export type Row = { id: string; thread: string; owner: string; body: string }
// `comments` is sliced by thread, `notes` is not
export type Table = 'comments' | 'notes'
export type User = 'ann' | 'bob' | 'mod'
export const USERS: readonly User[] = ['ann', 'bob', 'mod']
export const ROLES: Record<User, string[]> = { ann: [], bob: [], mod: ['moderator'] }

export type Action =
  // writes the host makes with `commit`
  | { do: 'insert'; table: Table; id: string; thread: string; owner: User }
  | { do: 'edit'; table: Table; id: string }
  | { do: 'reassign'; table: Table; id: string; owner: User }
  | { do: 'remove'; table: Table; id: string }
  // delete and re-create under the same id, in one commit
  | { do: 'move'; table: Table; id: string; thread: string }
  // writes a user makes on their own collection
  | { do: 'userInsert'; user: User; table: Table; thread: string }
  | { do: 'userEdit'; user: User; table: Table; id: string }
  | { do: 'userRemove'; user: User; table: Table; id: string }
  // a live query on one thread, or on the whole table
  | { do: 'open'; user: User; table: Table; thread: string | null }
  | { do: 'close'; user: User; table: Table; thread: string | null }
  // the network
  | { do: 'dial'; user: User }
  | { do: 'drop'; user: User }
  | { do: 'send'; user: User; frames: number }
  | { do: 'receive'; user: User; frames: number }
  // the room loses its memory and keeps its storage and sockets
  | { do: 'hibernate' }

export type History = { reads: Record<Table, VerbAccess>; oplogRetention: number; actions: readonly Action[] }

export type Settled = {
  database: Record<Table, Row[]>
  queries: { user: User; table: Table; thread: string | null; rows: Row[] }[]
}

export const DELTA = 'a reconnect caught up from its cursor'
export const TRIMMED = 'a cursor was older than the oplog'
export const MOVED = 'a row changed threads while a watcher of both was away'
export const WOKE = 'the room woke with a thread subscribed'
export const IN_FLIGHT = 'a socket dropped with frames in flight'

type Socket = PartyDbConnection & { up: ('accept' | { url: string } | { frame: string })[]; down: ('open' | SequencedBatch)[]; open: boolean; slot: Subscription[] | null }
type Query = { table: Table; thread: string | null; rows: () => Row[]; stop: () => Promise<void> }

const turn = () => new Promise<void>((resolve) => setImmediate(resolve))
const plain = ({ id, thread, owner, body }: Row): Row => ({ id, thread, owner, body })
const byId = (a: Row, b: Row) => (a.id < b.id ? -1 : 1)

export async function simulate(
  { reads, oplogRetention, actions }: History,
  watch: { frame?: (user: User, batch: SequencedBatch) => void; reach?: (state: string) => void },
): Promise<Settled> {
  const reach = watch.reach ?? (() => {})
  const schema = z.object({ id: z.string(), thread: z.string(), owner: z.string(), body: z.string() })
  const writes = { insert: 'authed', update: 'authed', delete: 'authed' } as const
  const comments = definePartyCollection({ name: 'comments', key: 'id', schema, ownerColumn: 'owner', sliceBy: 'thread', access: { read: reads.comments, ...writes } })
  const notes = definePartyCollection({ name: 'notes', key: 'id', schema, ownerColumn: 'owner', access: { read: reads.notes, ...writes } })
  const collections = [comments, notes]

  const { engine, db } = memoryEngine()
  for (const table of ['comments', 'notes']) db.exec(`CREATE TABLE ${table} (id TEXT PRIMARY KEY, thread TEXT NOT NULL, owner TEXT NOT NULL, body TEXT NOT NULL)`)
  const adapter = new SqliteAdapter(engine, collections, { oplogRetention })
  const stored = (table: Table) => (db.prepare(`SELECT * FROM ${table}`).all() as Row[]).map(plain).sort(byId)

  const sockets = new Map<string, Socket>()
  const audience = (who: Audience) =>
    [...sockets.values()].filter(({ viewer }) => who === 'all' || who === 'authed' || ('uid' in who ? viewer.uid === who.uid : viewer.roles?.includes(who.role)))
  let core!: PartyDbCore
  const wake = async () => {
    core = new PartyDbCore({
      collections,
      adapter,
      auth: () => (req) => {
        const user = req.headers.get('x-user') as User
        return { claims: { sub: user, roles: ROLES[user] } }
      },
      broadcast: (message, who) => audience(who).forEach((socket) => socket.send(message)),
      connections: () => sockets.values(),
      connectionsOf: audience,
    })
    await core.init()
  }
  await wake()

  let serial = 0
  const connect = (user: User) => {
    let socket: Socket | null = null
    let onBatch: (batch: SequencedBatch) => void = () => {}
    let subscribes: () => unknown = () => []
    const openers = new Set<() => void>()
    const closers = new Set<(code: number) => void>()
    // the refs of the subscribes that carried a cursor
    const resuming = new Set<number>()
    const sent = (frame: UpFrame) => {
      if ('subscribe' in frame && frame.since !== undefined && frame.ref !== undefined) resuming.add(frame.ref)
    }
    const hangUp = (code: number) => {
      if (!socket) return
      if (socket.down.length || socket.up.length) reach(IN_FLIGHT)
      sockets.delete(socket.id)
      core.disconnect(socket.id)
      socket = null
      closers.forEach((listener) => listener(code))
    }
    const transport: Transport = {
      subscribe: (listener, opts) => {
        onBatch = listener
        subscribes = opts?.subscribes ?? subscribes
        return () => {}
      },
      send: async (batches) => {
        const res = await core.handleWrite(new Request('https://room.test/', { method: 'POST', headers: { 'x-user': user }, body: JSON.stringify(batches) }))
        if (!res.ok) throw new Error(`write refused: ${res.status}`)
        return res.json()
      },
      sendFrame: (frame) => {
        sent(frame)
        socket?.up.push({ frame: JSON.stringify(frame) })
      },
      isOpen: () => !!socket?.open,
      onOpen: (listener) => (openers.add(listener), () => openers.delete(listener)),
      onClose: (listener) => (closers.add(listener), () => closers.delete(listener)),
      reconnect: () => hangUp(1000),
      close: () => hangUp(1000),
    }
    const party = createPartyDb(transport, collections, { settleTimeoutMs: Infinity })
    const queries = new Map<string, Query>()
    return {
      user,
      db: party.db as unknown as Record<Table, typeof party.db.notes>,
      queries,
      close: () => party.client.close(),
      online: () => socket !== null,
      drop: () => hangUp(1006),
      dial: () => {
        if (socket) return
        const frames = (subscribes() ?? []) as UpFrame[]
        frames.forEach(sent)
        const down: Socket['down'] = []
        const dialed: Socket = {
          id: `${user}-${serial++}`,
          viewer: { uid: user, roles: ROLES[user] },
          // the room hears live writes once it accepts a socket, before it answers the connect
          up: ['accept', { url: `https://room.test/?subscribe=${encodeURIComponent(JSON.stringify(frames))}` }],
          down,
          open: false,
          slot: null,
          send: (message) => {
            const batch = JSON.parse(message) as SequencedBatch
            watch.frame?.(user, batch)
            down.push(batch)
          },
          loadSubscriptions: () => dialed.slot,
          saveSubscriptions: (subscriptions) => void (dialed.slot = structuredClone(subscriptions)),
        }
        socket = dialed
      },
      sendOne: async () => {
        const item = socket?.up.shift()
        if (!socket || !item) return false
        if (item === 'accept') {
          sockets.set(socket.id, socket)
          socket.down.push('open')
        } else if ('url' in item) await core.connect(socket, item.url)
        else await core.handleMessage(socket, item.frame)
        return true
      },
      receiveOne: () => {
        const item = socket?.down.shift()
        if (!socket || !item) return false
        if (item === 'open') {
          socket.open = true
          openers.forEach((listener) => listener())
          return true
        }
        if (item.ref !== undefined && resuming.has(item.ref)) {
          if (item.reset) reach(TRIMMED)
          else if (item.ops.length) reach(DELTA)
        }
        onBatch(item)
        return true
      },
    }
  }
  const clients = new Map(USERS.map((user) => [user, connect(user)]))

  let version = 0
  const commit = (channel: Table, ...ops: WriteEvent[]) => core.commit([{ channel, ops }])
  const keyOf = (table: Table, thread: string | null) => `${table} ${thread ?? '*'}`

  const act = async (action: Action): Promise<void> => {
    switch (action.do) {
      case 'hibernate':
        if ([...sockets.values()].some((socket) => socket.slot?.length)) reach(WOKE)
        return wake()
      case 'insert':
      case 'edit':
      case 'reassign':
      case 'remove':
      case 'move': {
        const { table, id } = action
        const row = stored(table).find((r) => r.id === id)
        if (action.do === 'insert') {
          if (!row) await commit(table, { type: 'insert', value: { id, thread: action.thread, owner: action.owner, body: `v${version++}` } })
          return
        }
        if (!row) return
        if (action.do === 'edit') await commit(table, { type: 'update', value: { id, body: `v${version++}` } })
        else if (action.do === 'reassign') await commit(table, { type: 'update', value: { id, owner: action.owner } })
        else if (action.do === 'remove') await commit(table, { type: 'delete', value: row })
        else {
          const watching = (c: { queries: Map<string, Query> }, thread: string) => c.queries.has(keyOf(table, thread))
          if (row.thread !== action.thread && [...clients.values()].some((c) => !c.online() && watching(c, row.thread) && watching(c, action.thread))) reach(MOVED)
          await commit(table, { type: 'delete', value: row }, { type: 'insert', value: { ...row, thread: action.thread, body: `v${version++}` } })
        }
        return
      }
    }
    const client = clients.get(action.user)!
    switch (action.do) {
      case 'dial':
        return client.dial()
      case 'drop':
        return client.drop()
      case 'send':
        for (let n = 0; n < action.frames; n++) await client.sendOne()
        return
      case 'receive':
        for (let n = 0; n < action.frames; n++) client.receiveOne()
        return
      case 'open': {
        const { table, thread } = action
        const key = keyOf(table, thread)
        if (client.queries.has(key)) return
        const live = createLiveQueryCollection({
          startSync: true,
          query: (q) => {
            const all = q.from({ row: client.db[table] })
            return thread === null ? all : all.where(({ row }) => eq(row.thread, thread))
          },
        })
        const held = live.subscribeChanges(() => {})
        client.queries.set(key, {
          table,
          thread,
          rows: () => (live.toArray as Row[]).map(plain).sort(byId),
          stop: async () => {
            held.unsubscribe()
            await live.cleanup()
          },
        })
        return
      }
      case 'close': {
        const key = keyOf(action.table, action.thread)
        const query = client.queries.get(key)
        client.queries.delete(key)
        return query?.stop()
      }
    }
    // A user writes only where a query of theirs watches: a write nobody streams back is
    // rolled back by design (docs/architecture.md §18, "Not done").
    const { table } = action
    const collection = client.db[table]
    const watches = (thread: string) => table === 'notes' || client.queries.has(keyOf(table, thread)) || client.queries.has(keyOf(table, null))
    if (action.do === 'userInsert') {
      if (!watches(action.thread)) return
      const write = collection.insert({ id: `${action.user}${version++}`, thread: action.thread, owner: action.user, body: `v${version++}` })
      write.isPersisted.promise.catch(() => {})
      return
    }
    const row = collection.get(action.id)
    if (!row || !watches(row.thread)) return
    const write = action.do === 'userEdit' ? collection.update(action.id, (draft) => void (draft.body = `v${version++}`)) : collection.delete(action.id)
    write.isPersisted.promise.catch(() => {})
  }

  for (const action of actions) {
    await act(action)
    await turn()
  }

  // everyone reconnects, and the network empties
  for (let quiet = 0; quiet < 3; quiet++) {
    for (const client of clients.values()) {
      client.dial()
      while (await client.sendOne()) quiet = 0
      while (client.receiveOne()) quiet = 0
    }
    await turn()
  }

  const settled: Settled = {
    database: { comments: stored('comments'), notes: stored('notes') },
    queries: [...clients.values()].flatMap((c) => [...c.queries.values()].map(({ table, thread, rows }) => ({ user: c.user, table, thread, rows: rows() }))),
  }
  for (const client of clients.values()) {
    for (const query of client.queries.values()) await query.stop()
    client.close()
  }
  return settled
}
