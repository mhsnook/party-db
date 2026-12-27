// A real room in this process, and the socket a test drives by hand to reach it.
//
// Nothing moves until the test moves it: a frame in either direction waits in a queue,
// and `drop` loses whatever is still queued. A test file swaps the real socket out:
//   vi.mock('partysocket', async () => ({ default: (await import('./helpers/room.ts')).FakePartySocket }))
// This file must not import the client half: that imports partysocket, and the mock
// would wait on itself.

import { z } from 'zod'
import { PartyDbCore } from '../../src/server/core.ts'
import { SqliteAdapter } from '../../src/server/sqlite-adapter.ts'
import type { PartyDbConnection, Subscription } from '../../src/server/slices.ts'
import type { Viewer } from '../../src/server/access.ts'
import { definePartyCollection } from '../../src/schema.ts'
import type { WriteAck, WriteEvent } from '../../src/protocol.ts'
import { memoryEngine } from './sql-engine.ts'

// `rev` rises with every write in the room, so a client that shows an older rev after
// a newer one has applied ops out of order.
export type Row = { id: string; rev: number; owner?: string; thread_id?: string }

const notes = definePartyCollection<Row, 'notes'>({ name: 'notes', key: 'id' })
const mine = definePartyCollection<Row, 'mine'>({ name: 'mine', key: 'id', ownerColumn: 'owner' })
const feed = definePartyCollection<Row, 'feed'>({ name: 'feed', key: 'id', snapshot: false })
const comments = definePartyCollection({
  name: 'comments',
  key: 'id',
  schema: z.object({ id: z.string(), rev: z.number(), thread_id: z.string() }),
  sliceBy: 'thread_id',
  // so a reset replaces it, with its open slices; `notes` and `feed` stay
  access: 'authed',
})
export const collections = [notes, mine, feed, comments] as const

export type Channel = 'notes' | 'mine' | 'feed' | 'comments'
export const UNSLICED = ['notes', 'mine', 'feed'] as const

const turn = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
// long enough for a queued section, its reply, and TanStack's own microtasks
export const flush = async () => {
  await turn()
  await turn()
}

const rooms = new Map<string, Room>()

export class Room {
  readonly host = `room-${rooms.size}.example.com`
  readonly sockets = new Set<Served>()
  // the seq of the last op on each row, keyed `<channel>/<id>`
  readonly lastSeq = new Map<string, number>()
  core!: PartyDbCore
  private db!: ReturnType<typeof memoryEngine>['db']
  private rev = 0

  // `routed: false` is a composed host that hands the core no connections;
  // `forwards: false` one that also never passes the core its sockets' messages.
  private constructor(readonly opts: { retention?: number; routed?: boolean; forwards?: boolean }) {}

  static async open(opts: { retention?: number; routed?: boolean; forwards?: boolean } = {}): Promise<Room> {
    const room = new Room(opts)
    await room.boot()
    rooms.set(room.host, room)
    return room
  }

  // Start on empty storage. Again on a running room, it is a wipe: drop every socket first,
  // as the restart would.
  async boot(): Promise<void> {
    const { engine, db } = memoryEngine()
    db.exec(`CREATE TABLE comments (id TEXT PRIMARY KEY, rev INTEGER NOT NULL, thread_id TEXT NOT NULL)`)
    this.db = db
    this.core = new PartyDbCore({
      collections: [...collections],
      adapter: new SqliteAdapter(engine, [...collections], { oplogRetention: this.opts.retention ?? 0 }),
      broadcast: (message, audience) => {
        // every client here is signed in
        for (const s of this.sockets) {
          if (audience === 'all' || audience === 'authed' || (typeof audience === 'object' && 'uid' in audience && audience.uid === s.viewer.uid)) s.send(message)
        }
      },
      auth: () => (req) => ({ claims: { sub: req.headers.get('authorization')?.slice(7) ?? new URL(req.url).searchParams.get('token') } }),
      ...(this.opts.routed === false ? {} : { connections: () => this.sockets }),
    })
    await this.core.init()
    this.lastSeq.clear()
  }

  // Copy the storage. Calling the result puts it back, seqs included.
  backup(): () => void {
    const tables = (this.db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as { name: string }[]).map(({ name }) => ({
      name,
      rows: this.db.prepare(`SELECT * FROM "${name}"`).all() as Record<string, string | number | null>[],
    }))
    return () => {
      for (const { name, rows } of tables) {
        this.db.exec(`DELETE FROM "${name}"`)
        for (const row of rows) this.db.prepare(`INSERT INTO "${name}" VALUES (${Object.keys(row).map(() => '?').join(', ')})`).run(...Object.values(row))
      }
    }
  }

  nextRev(): number {
    return ++this.rev
  }

  // A write the server authors.
  async write(channel: Channel, type: WriteEvent['type'], row: Omit<Row, 'rev'>): Promise<void> {
    const stored = this.rows(channel).find((r) => r.id === row.id)
    const value = type === 'delete' ? { ...stored!, ...row } : { ...row, rev: this.nextRev() }
    this.saw(await this.core.commit([{ channel, ops: [{ type, value }] }]))
  }

  saw(batches: { channel: string; seq: unknown; ops: WriteEvent[] }[]): void {
    for (const b of batches) for (const op of b.ops) this.lastSeq.set(`${b.channel}/${op.value.id}`, Number(b.seq))
  }

  // what the tables hold, read without going through the core
  rows(channel: Channel): Row[] {
    const all = this.db.prepare(`SELECT * FROM "${channel}"`).all() as Record<string, unknown>[]
    return all.map((r) => (channel === 'comments' ? { ...r } : JSON.parse(r.data as string)) as Row)
  }
}

// One socket as the room holds it.
class Served implements PartyDbConnection {
  private slot: Subscription[] | null = null
  constructor(
    readonly id: string,
    readonly viewer: Viewer,
    readonly send: (message: string) => void,
  ) {}
  loadSubscriptions = () => this.slot
  saveSubscriptions = (subscriptions: Subscription[]) => void (this.slot = subscriptions)
}

let ids = 0

export class FakePartySocket {
  static last: FakePartySocket
  readonly CONNECTING = 0
  readonly OPEN = 1
  readyState = 3
  // frames on the wire, not delivered yet
  down: string[] = []
  up: string[] = []
  private served?: Served
  private listeners: Record<string, ((e: any) => void)[]> = {}
  private url = ''

  constructor(readonly opts: { host: string; query: () => Record<string, string> }) {
    FakePartySocket.last = this
  }

  static async fetch(info: { host: string }, init: RequestInit): Promise<Response> {
    const room = rooms.get(info.host)!
    const res = await room.core.handleWrite(new Request(`https://${info.host}/`, init))
    if (res.ok) room.saw(((await res.clone().json()) as WriteAck).changed!)
    return res
  }

  get room(): Room {
    return rooms.get(this.opts.host)!
  }

  // The room has accepted the socket, so writes reach it, but has not run `connect`.
  async accept(): Promise<void> {
    if (this.served) throw new Error('already connected')
    this.url = `https://${this.opts.host}/?${new URLSearchParams(this.opts.query())}`
    this.readyState = this.CONNECTING
    this.served = new Served(`c${++ids}`, await this.room.core.resolveViewer(new Request(this.url)), (message) => void this.down.push(message))
    this.room.sockets.add(this.served)
  }

  // `connect` answers, and the client's socket opens.
  async serve(): Promise<void> {
    const { core, opts } = this.room
    if (opts.routed === false) await core.connect(this.served!.send, this.url, this.served!.viewer)
    else await core.connect(this.served!, this.url)
    this.readyState = this.OPEN
    this.emit('open', {})
    await flush()
  }

  async dial(): Promise<void> {
    await this.accept()
    await this.serve()
  }

  get isOpen(): boolean {
    return this.readyState === this.OPEN
  }

  // Deliver the next `n` frames to the client.
  async deliver(n = this.down.length): Promise<void> {
    if (!this.isOpen) throw new Error('a socket delivers nothing before it opens')
    for (const data of this.down.splice(0, n)) this.emit('message', { data })
    await flush()
  }

  // Deliver the client's next `n` frames to the room.
  async pump(n = this.up.length): Promise<void> {
    const { core, opts } = this.room
    for (const data of this.up.splice(0, n)) {
      if (opts.forwards === false) continue
      if (opts.routed === false) await core.handleMessage(this.served!.send, data, this.served!.viewer)
      else await core.handleMessage(this.served!, data)
    }
    await flush()
  }

  // The connection dies, with every frame still on the wire.
  async drop(code = 1006): Promise<void> {
    this.hangUp(code)
    await flush()
  }

  private hangUp(code: number): void {
    if (this.served) {
      this.room.sockets.delete(this.served)
      this.room.core.disconnect(this.served.id)
    }
    this.served = undefined
    this.down = []
    this.up = []
    this.readyState = 3
    this.emit('close', { code, reason: '' })
  }

  // the PartySocket surface `partyTransport` uses
  addEventListener(type: string, listener: (e: any) => void): void {
    ;(this.listeners[type] ??= []).push(listener)
  }
  removeEventListener(type: string, listener: (e: any) => void): void {
    this.listeners[type] = (this.listeners[type] ?? []).filter((l) => l !== listener)
  }
  send(data: string): void {
    this.up.push(data)
  }
  // the redial is the test's to make
  reconnect(): void {
    this.hangUp(1000)
  }
  close(): void {
    this.hangUp(1000)
  }
  private emit(type: string, e: unknown): void {
    for (const listener of [...(this.listeners[type] ?? [])]) listener(e)
  }
}
