import { routePartykitRequest, type Connection, type ConnectionContext } from 'partyserver'
import {
  PartyDbServer,
  SqliteAdapter,
  authHooks,
  bearer,
  definePartyCollection,
  getTokenFromRequest,
  type AuthContext,
  type PartyCollection,
  type PersistenceAdapter,
  type SqlEngine,
  type WriteIdentity,
} from '../../src/server/index.ts'
import type { WriteBatch } from '../../src/protocol.ts'
import { notes, todos } from './collections.ts'
import { migrations } from './migrations/index.ts'
import { PACE_MS, type TraceBatch, type TraceEvent } from './trace.ts'

const USERS = new Set(['ana', 'bo'])
const OBSERVER = 'observer'
// A visitor's room is deleted this long after it first starts.
const ROOM_TTL_MS = 24 * 60 * 60 * 1000

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const keyOf = (batches: WriteBatch[]) => String(batches[0]?.ops[0]?.value?.id ?? '')

// The rows every new room starts with, committed by the room itself.
const SEED: WriteBatch[] = [
  {
    channel: 'todos',
    ops: [
      { type: 'insert', value: { id: 'seed-venue', title: 'Book the back room', done: true, owner_id: 'ana' } },
      { type: 'insert', value: { id: 'seed-lanterns', title: 'Order forty paper lanterns', done: false, owner_id: 'bo' } },
    ],
  },
  { channel: 'notes', ops: [{ type: 'insert', value: { id: 'seed-ana-note', title: 'Bo turns 30, keep it quiet', done: false, owner_id: 'ana' } }] },
  { channel: 'notes', ops: [{ type: 'insert', value: { id: 'seed-bo-note', title: 'Ask Ana about the playlist', done: false, owner_id: 'bo' } }] },
]

// The demo's identity is the token itself: 'ana' or 'bo'. A real app verifies a
// signed token here and returns its claims.
function identityOf(req: Request): WriteIdentity | null {
  const token = getTokenFromRequest(req)
  return token && USERS.has(token) ? { claims: { sub: token } } : null
}

// One room class per storage mode. Both run the same collections for the same
// client; only `createAdapter` and the server-side collection shapes differ.
abstract class DemoRoom extends PartyDbServer {
  auth = identityOf

  // keys of the writes in flight from the page, so seeds and snapshots stay quiet
  private traced = new Set<string>()
  private tracing: string | null = null

  protected abstract migrate(): void

  protected trace(event: TraceEvent) {
    const frame = JSON.stringify({ trace: event })
    for (const conn of this.getConnections(OBSERVER)) conn.send(frame)
  }

  protected engine(): SqlEngine {
    return {
      exec: (query, ...bindings) => {
        if (this.tracing) {
          const phase = /^\s*select/i.test(query) ? 'read' : 'write'
          this.trace({ kind: 'sql', key: this.tracing, phase, sql: query.replace(/\s+/g, ' ').trim(), binds: bindings })
        }
        return this.ctx.storage.sql.exec(query, ...bindings)
      },
      transaction: (fn) => this.ctx.storage.transactionSync(fn),
    }
  }

  protected createAdapter(): PersistenceAdapter {
    const inner = new SqliteAdapter(this.engine(), this.collections, { oplogRetention: 500 })
    const room = this
    const readersOf = (batch: { channel: string; ops: { value: Record<string, unknown> }[] }): TraceBatch['readers'] => {
      const collection = room.collections.find((c) => c.name === batch.channel)
      const read = typeof collection?.access === 'object' && 'read' in collection.access ? collection.access.read : 'owner'
      if (read === 'public') return 'everyone'
      return [...new Set(batch.ops.map((op) => String(op.value.owner_id)))]
    }
    return {
      init: () => inner.init(),
      snapshot: (channel, slice) => inner.snapshot(channel, slice),
      replaySince: (since, channel) => inner.replaySince(since, channel),
      async readRows(channel, keys) {
        const key = String(keys[0] ?? '')
        if (!room.traced.has(key)) return inner.readRows!(channel, keys)
        room.tracing = key
        try {
          return await inner.readRows!(channel, keys)
        } finally {
          room.tracing = null
        }
      },
      async write(batches) {
        const key = keyOf(batches)
        if (!room.traced.has(key)) return inner.write(batches)
        room.trace({ kind: 'begin', key })
        await sleep(PACE_MS * 2)
        room.tracing = key
        let sequenced
        try {
          sequenced = await inner.write(batches)
        } catch (e) {
          room.tracing = null
          room.trace({ kind: 'rollback', key, error: e instanceof Error ? e.message : String(e) })
          throw e
        }
        room.tracing = null
        room.trace({
          kind: 'commit',
          key,
          batches: sequenced.map((b) => ({ channel: b.channel, seq: b.seq, rows: b.ops.map((op) => op.value), readers: readersOf(b) })),
        })
        // hold the queue until the page's dot reaches the fan-out, then let the
        // core broadcast
        await sleep(PACE_MS * 3)
        return sequenced
      },
    }
  }

  async onStart() {
    this.migrate()
    await super.onStart()
    if (!(await this.ctx.storage.get('seeded'))) {
      await this.commit(SEED)
      await this.ctx.storage.put('seeded', true)
      await this.ctx.storage.setAlarm(Date.now() + ROOM_TTL_MS)
    }
  }

  async onAlarm() {
    for (const conn of this.getConnections()) conn.close(1000, 'demo room expired')
    await this.ctx.storage.deleteAll()
    this.ctx.abort('demo room expired')
  }

  async getConnectionTags(conn: Connection, ctx: ConnectionContext): Promise<string[]> {
    const tags = await super.getConnectionTags(conn, ctx)
    return new URL(ctx.request.url).searchParams.has(OBSERVER) ? [...tags, OBSERVER] : tags
  }

  async onRequest(req: Request): Promise<Response> {
    let body: WriteBatch[] = []
    try {
      body = (await req.clone().json()) as WriteBatch[]
    } catch {
      return super.onRequest(req)
    }
    const key = keyOf(body)
    const from = identityOf(req)?.claims?.sub
    this.traced.add(key)
    try {
      this.trace({
        kind: 'arrive',
        key,
        from: typeof from === 'string' ? from : null,
        ops: body.flatMap((b) => b.ops.map((op) => ({ channel: b.channel, verb: op.type, key: String(op.value.id) }))),
      })
      await sleep(PACE_MS * 2)
      const res = await super.onRequest(req)
      this.trace({ kind: 'response', key, status: res.status, body: await res.clone().json().catch(() => null) })
      return res
    } finally {
      this.traced.delete(key)
    }
  }
}

// Mode 1: your tables in the Durable Object's own SQLite.
export class SqliteRoom extends DemoRoom {
  collections: PartyCollection<any>[] = [todos, notes]
  protected migrate() {
    for (const sql of migrations) this.ctx.storage.sql.exec(sql)
  }
}

// Mode 0: the same collections with no schema, so party-db stores each row as
// JSON in a table it owns. No DDL, and no CHECK constraint to refuse anything.
export class BlobRoom extends DemoRoom {
  collections: PartyCollection<any>[] = [
    definePartyCollection({ name: 'todos', key: 'id', ownerColumn: 'owner_id', access: todos.access }),
    definePartyCollection({ name: 'notes', key: 'id', ownerColumn: 'owner_id' }),
  ]
  protected migrate() {}
}

// Reads are open; a write needs a token. This runs in the Worker, before the room wakes.
const authorize = (req: Request, { kind }: AuthContext) => {
  if (kind === 'connect') return true
  return bearer(req) ? true : { ok: false, status: 401, error: 'a write token is required' }
}

export default {
  async fetch(req: Request, env: unknown): Promise<Response> {
    const response = await routePartykitRequest(req, env as never, authHooks(authorize))
    return response ?? new Response('not found', { status: 404 })
  },
}
