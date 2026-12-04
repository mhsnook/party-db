// A stand-in for a party-db room, run in the browser. It follows the steps a
// real room takes for a write and reports each one as a trace event, which the
// Animator draws. The SQL it reports is illustrative: it is shaped like what
// party-db runs, but nothing here executes it.

export type Channel = 'todos' | 'notes'
export type Mode = 'blob' | 'sqlite'
export type Row = { id: string; title: string; done: boolean; owner_id: string }

export type TraceBatch = {
  channel: Channel
  seq: number
  rows: Row[]
  // 'everyone' for a public read; otherwise the uids whose sockets get the batch
  readers: 'everyone' | string[]
}

export type TraceEvent =
  | { kind: 'arrive'; key: string; from: string; channel: Channel; verb: string; policy: string }
  | { kind: 'sql'; key: string; phase: 'read' | 'write'; sql: string; binds: unknown[] }
  | { kind: 'begin'; key: string }
  | { kind: 'commit'; key: string; batches: TraceBatch[] }
  | { kind: 'rollback'; key: string; error: string }
  | { kind: 'response'; key: string; status: number; body: unknown }

export type WriteResult = { ok: true; seq: number } | { ok: false; status: number; error: string; constraint?: string }

// How long the room holds each write at each step. The Animator spends the same
// time on each wire, so the dots and the room stay in step.
export const PACE_MS = 420

// todos: everyone reads, any signed-in writer inserts, only the owner edits.
// notes: only the owner, for every verb.
const POLICY = {
  todos: { read: 'public', insert: 'authed', update: 'owner' },
  notes: { read: 'owner', insert: 'owner', update: 'owner' },
} as const
const MEANS = { public: 'anyone', authed: 'any signed-in writer', owner: "only the row's owner" } as const

const TITLE_LIMIT = 60

const SEED: [Channel, Row][] = [
  ['todos', { id: 'seed-venue', title: 'Book the back room', done: true, owner_id: 'ana' }],
  ['todos', { id: 'seed-lanterns', title: 'Order forty paper lanterns', done: false, owner_id: 'bo' }],
  ['notes', { id: 'seed-ana-note', title: 'Bo turns 30, keep it quiet', done: false, owner_id: 'ana' }],
  ['notes', { id: 'seed-bo-note', title: 'Ask Ana about the playlist', done: false, owner_id: 'bo' }],
]

const sleep = (ms: number) =>
  new Promise((r) => setTimeout(r, matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : ms))

export type Op = { channel: Channel; verb: 'insert' | 'update'; row: Row; changes: Partial<Row> }
type Fanout = (uid: string | 'everyone', channel: Channel, row: Row) => void

export class SimRoom {
  private rows = new Map<string, { channel: Channel; row: Row }>()
  private seq = SEED.length
  private queue: Promise<unknown> = Promise.resolve()
  private listeners = new Set<(event: TraceEvent) => void>()

  constructor(
    readonly mode: Mode,
    private fanout: Fanout,
  ) {
    for (const [channel, row] of SEED) this.rows.set(row.id, { channel, row })
  }

  // what a client receives on connect: every row it can read
  snapshot(uid: string): { channel: Channel; row: Row }[] {
    return [...this.rows.values()].filter(({ channel, row }) => POLICY[channel].read === 'public' || row.owner_id === uid)
  }

  onTrace(listener: (event: TraceEvent) => void) {
    this.listeners.add(listener)
    return () => void this.listeners.delete(listener)
  }

  private trace(event: TraceEvent) {
    for (const l of this.listeners) l(event)
  }

  async write(from: string, op: Op): Promise<WriteResult> {
    const key = op.row.id
    const policy = POLICY[op.channel][op.verb]
    this.trace({ kind: 'arrive', key, from, channel: op.channel, verb: op.verb, policy: `'${policy}' → ${MEANS[policy]}` })
    await sleep(PACE_MS * 2)
    // the room commits one write at a time
    const result = this.queue.then(() => this.commit(from, op))
    this.queue = result.catch(() => {})
    const res = await result
    this.trace({
      kind: 'response',
      key,
      status: res.ok ? 200 : res.status,
      body: res.ok ? { accepted: [{ channel: op.channel, seq: res.seq }] } : { error: res.error, constraint: res.constraint },
    })
    return res
  }

  private async commit(from: string, op: Op): Promise<WriteResult> {
    const key = op.row.id
    const table = `"${op.channel}"`
    const blob = this.mode === 'blob'

    if (op.verb === 'update') {
      this.trace({
        kind: 'sql',
        key,
        phase: 'read',
        sql: blob ? `SELECT data FROM ${table} WHERE k IN (?)` : `SELECT * FROM ${table} WHERE "id" IN (?)`,
        binds: [key],
      })
      const stored = this.rows.get(key)
      if (!stored) return { ok: false, status: 409, error: 'missing row' }
      if (stored.row.owner_id !== from) return { ok: false, status: 403, error: `that row on ${table} is not yours to update` }
    }

    this.trace({ kind: 'begin', key })
    await sleep(PACE_MS * 2)

    const resolved: Row = { ...(this.rows.get(key)?.row ?? op.row), ...op.changes }
    const cols = Object.keys(op.changes)
    const values = cols.map((c) => {
      const v = op.changes[c as keyof Row]
      return typeof v === 'boolean' ? Number(v) : v
    })
    if (blob) {
      this.trace({
        kind: 'sql',
        key,
        phase: 'write',
        sql: `INSERT INTO ${table} (k, data) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET data = excluded.data`,
        binds: [key, JSON.stringify(resolved)],
      })
    } else if (op.verb === 'insert') {
      this.trace({
        kind: 'sql',
        key,
        phase: 'write',
        sql: `INSERT INTO ${table} (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${cols.map(() => '?').join(', ')}) RETURNING *`,
        binds: values,
      })
    } else {
      this.trace({
        kind: 'sql',
        key,
        phase: 'write',
        sql: `UPDATE ${table} SET ${cols.map((c) => `"${c}" = ?`).join(', ')} WHERE "id" = ? RETURNING *`,
        binds: [...values, key],
      })
    }

    // only the SQLite room has the table, and so the CHECK constraint
    if (!blob && op.channel === 'todos' && resolved.title.length > TITLE_LIMIT) {
      const error = 'CHECK constraint failed: todos_title_len'
      this.trace({ kind: 'rollback', key, error })
      return { ok: false, status: 409, error, constraint: 'CHECK: todos_title_len' }
    }

    this.seq += 1
    const seq = this.seq
    this.trace({
      kind: 'sql',
      key,
      phase: 'write',
      sql: 'INSERT INTO _oplog (channel, ops) VALUES (?, ?) RETURNING seq',
      binds: [op.channel, JSON.stringify([{ type: op.verb, value: resolved }])],
    })
    this.rows.set(key, { channel: op.channel, row: resolved })
    const readers = POLICY[op.channel].read === 'public' ? 'everyone' : [resolved.owner_id]
    this.trace({ kind: 'commit', key, batches: [{ channel: op.channel, seq, rows: [resolved], readers }] })

    // the room holds the queue until the page's dot reaches the clients
    await sleep(PACE_MS * 4)
    if (readers === 'everyone') this.fanout('everyone', op.channel, resolved)
    else for (const uid of readers) this.fanout(uid, op.channel, resolved)
    return { ok: true, seq }
  }
}
