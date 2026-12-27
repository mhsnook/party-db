// A real client of a `Room`: `createPartyDb` over the real `partyTransport`, on a socket
// the test drives. Only PartySocket is a fake (helpers/room.ts), so the URL of a dial, the
// frames a client sends up and its POSTs are the ones production sends.

import { createLiveQueryCollection, eq, type Collection } from '@tanstack/db'
import { createPartyDb, partyTransport } from '../../src/client/party-db.ts'
import { DroppedError, WriteError } from '../../src/client/errors.ts'
import type { ChannelSink } from '../../src/client/apply.ts'
import type { Transport } from '../../src/client/sync-client.ts'
import type { SequencedBatch, WriteEvent } from '../../src/protocol.ts'
import { collections, flush, FakePartySocket, UNSLICED, type Channel, type Room, type Row } from './room.ts'

// The key of the query that watches every thread: a whole-channel subscription.
export const EVERY_THREAD = '*'

type Settling = { channel: Channel; thread?: string; outcome?: 'resolved' | Error; excused?: boolean }

// One client, and a log of every op its collections were handed.
export class Client {
  readonly socket: FakePartySocket
  readonly party: ReturnType<typeof createPartyDb<typeof collections>>
  readonly writes: Settling[] = []
  readonly threads = new Map<string, Collection<any, any, any>>()
  // broken invariants, in words
  readonly violations: string[] = []
  private keepers = new Map<string, () => void>()
  private applied = new Map<string, Map<string, { rev: number; gone: boolean }>>()
  // the seq of the last snapshot frame delivered for each channel
  private snapshotAt = new Map<string, number>()
  private loads: { done: boolean }[] = []

  // An app's own transport: `bare` has only the two required methods, and `older` has
  // every method but predates `subscribes`, so it dials with `since`.
  constructor(
    readonly room: Room,
    readonly uid: string,
    opts: { bare?: boolean; older?: boolean } = {},
  ) {
    const full = partyTransport({ host: room.host, room: 'r', token: uid })
    this.socket = FakePartySocket.last
    const transport: Transport = opts.bare
      ? { subscribe: (cb, o) => full.subscribe(cb, o), send: (b) => full.send(b) }
      : opts.older
        ? { ...full, subscribe: (cb, o) => full.subscribe(cb, { since: o?.since }) }
        : full
    this.socket.addEventListener('message', (e) => this.inspect(JSON.parse(e.data)))
    this.party = createPartyDb(transport, collections, { settleTimeoutMs: Infinity })
    this.spyOnSinks()
    this.party.onReset(() => {
      // the app's part: queries go onto the collections the reset replaced
      const threads = [...this.threads.keys()]
      this.threads.clear()
      if (this.keepers.has('mine')) this.open('mine')
      for (const thread of threads) this.watch(thread)
    })
  }

  // Start syncing an unsliced collection, and keep it from being garbage-collected.
  open(channel: (typeof UNSLICED)[number]): void {
    const collection = this.party.db[channel] as Collection<any>
    this.track(collection.preload())
    const sub = collection.subscribeChanges(() => {})
    this.keepers.set(channel, () => sub.unsubscribe())
  }

  openAll(): this {
    for (const channel of UNSLICED) this.open(channel)
    return this
  }

  // TanStack drops the collection's rows, then a query starts it again.
  async reopen(channel: (typeof UNSLICED)[number]): Promise<void> {
    this.keepers.get(channel)?.()
    await (this.party.db[channel] as Collection<any>).cleanup()
    this.applied.delete(channel)
    this.open(channel)
    await flush()
  }

  watch(thread: string): void {
    const query = createLiveQueryCollection((q) => {
      const all = q.from({ c: this.party.db.comments })
      return thread === EVERY_THREAD ? all : all.where(({ c }) => eq(c.thread_id, thread))
    })
    this.threads.set(thread, query)
    this.track(query.preload())
  }

  async unwatch(thread: string): Promise<void> {
    // a write to a slice its writer stops watching never streams back (§18)
    for (const write of this.writes) if (write.channel === 'comments' && (thread === EVERY_THREAD || write.thread === thread)) write.excused = true
    await this.threads.get(thread)?.cleanup()
    this.threads.delete(thread)
    await flush()
  }

  write(channel: Channel, type: WriteEvent['type'], row: Omit<Row, 'rev'>): Settling {
    const collection = this.party.db[channel] as Collection<any>
    const rev = this.room.nextRev()
    const tx =
      type === 'insert'
        ? collection.insert({ ...row, rev, ...(channel === 'mine' ? { owner: this.uid } : {}) })
        : type === 'update'
          ? collection.update(row.id, (draft: Row) => void (draft.rev = rev))
          : collection.delete(row.id)
    const write: Settling = { channel, thread: channel === 'comments' ? row.thread_id : undefined }
    this.writes.push(write)
    tx.isPersisted.promise.then(
      () => (write.outcome = 'resolved'),
      (error: Error) => (write.outcome = error),
    )
    return write
  }

  ids(channel: Channel): string[] {
    return [...(this.party.db[channel] as Collection<any>).keys()].map(String).sort()
  }

  // Reconnect if the socket is down, then move every frame until none is left.
  async quiet(): Promise<void> {
    if (this.socket.readyState === this.socket.CONNECTING) await this.socket.serve()
    if (!this.socket.isOpen) await this.socket.dial()
    do {
      await this.socket.pump()
      await this.socket.deliver()
    } while (this.socket.up.length || this.socket.down.length)
  }

  // The four invariants, once the room is quiet:
  //   convergence  each collection holds what a fresh load would send this viewer
  //   order        no row is overwritten by an older version, outside a reset
  //   settlement   every write settled, and an acknowledged one did not fail
  //   reach        nothing arrived that the viewer may not read or did not ask for
  check(): string[] {
    const wrong = [...this.violations]
    const compare = (what: string, held: Iterable<Row>, wanted: Row[]) => {
      const text = (rows: Iterable<Row>) =>
        [...rows]
          .map((r) => `${r.id}@${r.rev}`)
          .sort()
          .join(' ')
      const [has, should] = [text(held), text(wanted)]
      if (has !== should) wrong.push(`convergence: ${what} holds [${has}], the room has [${should}]`)
    }
    if (this.keepers.has('notes')) compare('notes', this.party.db.notes.values(), this.room.rows('notes'))
    if (this.keepers.has('mine')) compare('mine', this.party.db.mine.values(), this.room.rows('mine').filter((r) => r.owner === this.uid))
    if (this.keepers.has('feed')) {
      // a tail collection holds what was written since its last reset, and may hold more
      const held = [...this.party.db.feed.values()]
      const from = this.snapshotAt.get('feed') ?? 0
      const wanted = this.room.rows('feed').filter((r) => this.room.lastSeq.get(`feed/${r.id}`)! > from || held.some((h) => h.id === r.id))
      compare('feed', held, wanted)
    }
    for (const [thread, query] of this.threads) {
      compare(`thread ${thread}`, query.values(), this.room.rows('comments').filter((r) => thread === EVERY_THREAD || r.thread_id === thread))
    }
    for (const write of this.writes) {
      if (write.outcome === undefined && !write.excused) wrong.push(`settlement: a write to ${write.channel} never settled`)
      if (write.outcome instanceof Error && !(write.outcome instanceof WriteError || write.outcome instanceof DroppedError)) {
        wrong.push(`settlement: a write to ${write.channel} failed with ${write.outcome}`)
      }
    }
    if (this.loads.some((load) => !load.done)) wrong.push('settlement: a collection or query is still loading')
    return wrong
  }

  private track(loading: Promise<unknown>): void {
    const load = { done: false }
    this.loads.push(load)
    const done = () => void (load.done = true)
    loading.then(done, done)
  }

  private inspect(frame: SequencedBatch): void {
    if (frame.reset) this.snapshotAt.set(frame.channel, Number(frame.seq))
    if (frame.channel !== 'mine') return
    for (const op of frame.ops) if (op.value.owner !== this.uid) this.violations.push(`reach: ${this.uid} was sent ${op.value.owner}'s row ${op.value.id}`)
  }

  private spyOnSinks(): void {
    const { client } = this.party
    const register = client.register.bind(client)
    const registerSliced = client.registerSliced.bind(client)
    client.register = (channel, sink) => register(channel, this.spy(channel, sink))
    client.registerSliced = (channel, sink, opts) => registerSliced(channel, this.spy(channel, sink), opts)
  }

  private spy(channel: string, sink: ChannelSink): ChannelSink {
    const seen = new Map<string, { rev: number; gone: boolean }>()
    this.applied.set(channel, seen)
    return {
      ...sink,
      truncate: () => (seen.clear(), sink.truncate()),
      write: (op) => {
        // a delete by key is the client clearing a slice for its snapshot
        if (!('value' in op)) seen.delete(String(op.key))
        else {
          const row = op.value as Row
          const last = seen.get(row.id)
          if (op.type === 'delete') seen.set(row.id, { rev: last?.rev ?? 0, gone: true })
          else {
            if (last && (row.rev < last.rev || (row.rev === last.rev && last.gone))) {
              this.violations.push(`order: ${channel}/${row.id} went from rev ${last.rev}${last.gone ? ' (deleted)' : ''} back to ${row.rev}`)
            }
            seen.set(row.id, { rev: row.rev, gone: false })
          }
          if (channel === 'comments' && op.type !== 'delete' && !this.threads.has(row.thread_id!) && !this.threads.has(EVERY_THREAD)) {
            this.violations.push(`reach: a row of thread ${row.thread_id} arrived, which nobody watches`)
          }
        }
        sink.write(op)
      },
    }
  }
}
