// This oracle owns the promise that a room enforcing cookbook 6's friends-only
// posts sends each socket exactly the posts its user may read, and commits exactly
// the writes cookbook 5's owner rules allow. It drives a real `PartyDbCore` over
// SQLite through its public seams, and owns the access layer
// (`src/server/access.ts`) and the core's viewer, fan-out and replay paths.
//
// ```ts
// read: (post, v) => or(eq(post.visibility, 'public'), eq(post.author_id, v.uid), inArray(post.author_id, v.friends))
// POST insert { id, visibility }           // → 200, author_id stamped from the writer
// POST update of someone else's post       // → 403, nothing fans out
// a live socket                            // → holds exactly the posts its user may read
// refreshViewer(uid) after an unfriending  // → their sockets drop the friend's posts
// reconnect ?since=<cursor>                // → the same rows as a fresh connect
// ```
//
// The rows a socket holds are rebuilt from the frames it received, applied the way
// TanStack DB applies them: a reset replaces the channel, an insert of a key the
// socket already holds is an error, an update upserts, a delete of a missing key
// does nothing. So a socket that was sent too much, too little, or an op in the
// wrong form shows up as a wrong set of rows or an apply error. An update that
// carries a `previousValue` for a key the socket does not hold has leaked a row
// the user could not read, and that is its own failure.
//
// A user's viewer is their friends list as the room last loaded it. The graph is
// changed only through a step that also calls `refreshViewer`, which is the
// contract cookbook 6 states. Under it, the viewer the room holds always equals the
// graph, so the expected rows depend on the table and the graph alone, never on
// when a socket connected or whether the room hibernated. A room that wakes loses
// its cached viewers and loads them again; that must change nothing a client sees.
// A `loadViewer` that throws for a user denies that user every post of an
// expression-rule collection, public ones included, until a load succeeds: a read
// rule fails closed. A string policy never calls the loader, so it is unaffected.
//
// Postgres. The room plays cookbook 6 as RLS: the read rule is a SELECT policy,
// the owner rules are INSERT, UPDATE and DELETE policies, a fresh connect is a
// SELECT under the user's role, and host `commit()` is the table owner, which RLS
// does not bind. `test/postgres-equivalents.ts` lists each law's Postgres answer and
// where the room differs on purpose: an update or delete of another user's row is
// a 403 here and matches no row there; an update of a missing row is a 409 here; a
// failed `loadViewer` empties the collection here where a failing policy subquery
// errors the SELECT there. The live-socket and prior-row laws have no Postgres
// counterpart, since Postgres pushes nothing. The Postgres lane checks every
// Postgres answer the list cites. This oracle never runs Postgres.
//
// The authority is cookbook 5 (the owner write rules and their 401/403/409
// statuses), cookbook 6 and issue #33's Stage B notes (move-in, move-out,
// refreshViewer), architecture §8 (a `?since` reconnect converges on what a fresh
// connect gets), §16 (an update of a missing row is 409 missing-row) and §17 (a
// row changing hands reaches both owners).
//
// Limits: one collection; three users, an anonymous visitor, two keys and five
// socket seats; node:sqlite and an in-process core, so hibernation is modeled as
// a new core over the same database, and partyserver's tags and socket lifecycle
// are out of reach; no concurrent writers.

import fc from 'fast-check'
import { differs, oracleProperty, pass, type ConstructedHistory, type Observation, type Verdict } from '@tanstack/oracles'
import { eq, inArray, or } from '@tanstack/db'
import { z } from 'zod'
import { PartyDbCore } from '../src/server/core.ts'
import { SqliteAdapter } from '../src/server/sqlite-adapter.ts'
import { MissedUpdateError } from '../src/server/persistence.ts'
import { bearer } from '../src/server/auth.ts'
import type { PartyDbConnection } from '../src/server/slices.ts'
import { definePartyCollection } from '../src/schema.ts'
import type { SequencedBatch, WriteAck, WriteBatch } from '../src/protocol.ts'
import { memoryEngine } from './helpers/sql-engine.ts'

// ---- the grammar ----

type User = 'alice' | 'bob' | 'carol'
type Actor = User | 'anon'
type Key = 'p0' | 'p1'
type Visibility = 'public' | 'friends'
type Step =
  | { kind: 'insert'; actor: Actor; key: Key; visibility: Visibility; author: 'omit' | 'self' | User }
  | { kind: 'update'; actor: Actor; key: Key; field: 'visibility' | 'body' | 'author'; visibility: Visibility; to: User }
  | { kind: 'delete'; actor: Actor; key: Key }
  | { kind: 'host'; key: Key; field: 'visibility' | 'author'; visibility: Visibility; to: User }
  | { kind: 'friends'; uid: User; list: User[] }
  // the user's loader throws from now until their next `friends` step
  | { kind: 'break'; uid: User }
  | { kind: 'drop'; seat: number }
  | { kind: 'dial'; seat: number; fresh: boolean }
  | { kind: 'wake' }
type History = Step[]

// seat → the user whose socket it is. Seat 4 is alice's second tab.
const SEATS: (User | null)[] = ['alice', 'bob', 'carol', null, 'alice']
const USERS: User[] = ['alice', 'bob', 'carol']

const user = fc.constantFrom<User>('alice', 'bob', 'carol')
const actor = fc.constantFrom<Actor>('alice', 'bob', 'carol', 'anon')
const key = fc.constantFrom<Key>('p0', 'p1')
const visibility = fc.constantFrom<Visibility>('public', 'friends')
const seat = fc.constantFrom(0, 1, 2, 3, 4)
const step: fc.Arbitrary<Step> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ kind: fc.constant('insert' as const), actor, key, visibility, author: fc.constantFrom<'omit' | 'self' | User>('omit', 'self', 'alice', 'bob', 'carol') }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant('update' as const), actor, key, field: fc.constantFrom<'visibility' | 'body' | 'author'>('visibility', 'body', 'author'), visibility, to: user }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('delete' as const), actor, key }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('host' as const), key, field: fc.constantFrom<'visibility' | 'author'>('visibility', 'author'), visibility, to: user }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant('friends' as const), uid: user, list: fc.uniqueArray(user, { maxLength: 3 }) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('drop' as const), seat }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('dial' as const), seat, fresh: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('wake' as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('break' as const), uid: user }) },
)
const history: fc.Arbitrary<History> = fc.array(step, { maxLength: 12 })

// ---- the model ----

type Post = { id: Key; author_id: User; visibility: Visibility; body: string }
type StepExpect = {
  outcome?: number | 'ok' | 'missing'
  table: Post[]
  seats: (Post[] | null)[]
  fresh: Record<Actor, Post[]>
  states: string[]
}
type Expected = StepExpect[]

const sortRows = (rows: Iterable<Post>) => [...rows].sort((a, b) => a.id.localeCompare(b.id))

// 'friends' is cookbook 6's expression rule; 'owner' is cookbook 5's string
// policy, which reads a post only by its author whatever its visibility.
type ReadMode = 'friends' | 'owner'

function mayRead(mode: ReadMode, uid: User | null, post: Post, graph: Map<User, Set<User>>, broken: Set<User>): boolean {
  if (mode === 'owner') return uid !== null && post.author_id === uid
  if (uid !== null && broken.has(uid)) return false
  if (post.visibility === 'public') return true
  if (uid === null) return false
  return post.author_id === uid || graph.get(uid)?.has(post.author_id) === true
}

// The writer's verdict, in the order cookbook 5 states the checks: who you are,
// what you claim in the payload, the stored row, then the database.
function writeOutcome(s: Extract<Step, { actor: Actor }>, table: Map<Key, Post>): { status: number; apply?: () => void } {
  if (s.actor === 'anon') return { status: 401 }
  const me = s.actor
  const stored = table.get(s.key)
  if (s.kind === 'insert') {
    if (s.author !== 'omit' && s.author !== 'self' && s.author !== me) return { status: 403 }
    if (stored) return { status: 409 }
    return { status: 200, apply: () => table.set(s.key, { id: s.key, author_id: me, visibility: s.visibility, body: '' }) }
  }
  if (s.kind === 'update') {
    if (s.field === 'author' && s.to !== me) return { status: 403 }
    if (stored && stored.author_id !== me) return { status: 403 }
    if (!stored) return { status: 409 }
    return { status: 200, apply: () => table.set(s.key, patch(stored, s.field, s.visibility, s.to)) }
  }
  if (stored && stored.author_id !== me) return { status: 403 }
  return { status: 200, apply: () => table.delete(s.key) }
}

function patch(post: Post, field: 'visibility' | 'body' | 'author', vis: Visibility, to: User): Post {
  if (field === 'visibility') return { ...post, visibility: vis }
  if (field === 'body') return { ...post, body: `${post.body}+` }
  return { ...post, author_id: to }
}

function model(h: History, mode: ReadMode): Expected {
  const table = new Map<Key, Post>()
  const graph = new Map<User, Set<User>>()
  const broken = new Set<User>()
  const online = SEATS.map(() => true)
  const visibleTo = (uid: User | null) => sortRows([...table.values()].filter((p) => mayRead(mode, uid, p, graph, broken)))
  let before = SEATS.map((uid) => visibleTo(uid))
  return h.map((s) => {
    const states: string[] = []
    let outcome: StepExpect['outcome']
    if (s.kind === 'insert' || s.kind === 'update' || s.kind === 'delete') {
      const verdict = writeOutcome(s, table)
      outcome = verdict.status
      verdict.apply?.()
      if (verdict.status === 200) states.push('write-committed')
      else states.push('write-refused')
    } else if (s.kind === 'host') {
      const stored = table.get(s.key)
      outcome = stored ? 'ok' : 'missing'
      if (stored) {
        table.set(s.key, patch(stored, s.field, s.visibility, s.to))
        if (s.field === 'author' && s.to !== stored.author_id) states.push('row-changes-hands')
      }
    } else if (s.kind === 'friends') {
      graph.set(s.uid, new Set(s.list))
      broken.delete(s.uid)
      if (SEATS.some((u, i) => u === s.uid && !online[i])) states.push('refresh-while-offline')
    } else if (s.kind === 'break') {
      broken.add(s.uid)
      if (mode === 'friends' && table.size) states.push('loader-failed')
    } else if (s.kind === 'drop') {
      online[s.seat] = false
    } else if (s.kind === 'dial') {
      if (!s.fresh && !online[s.seat]) states.push('reconnect-since')
      online[s.seat] = true
    } else {
      states.push('wake')
    }
    const after = SEATS.map((uid) => visibleTo(uid))
    SEATS.forEach((_, i) => {
      if (!online[i]) return
      const had = new Set(before[i]!.map((p) => p.id))
      const has = new Set(after[i]!.map((p) => p.id))
      if ([...has].some((id) => !had.has(id)) && s.kind !== 'insert' && s.kind !== 'dial') states.push('row-moves-in')
      if ([...had].some((id) => !has.has(id)) && s.kind !== 'delete') states.push('row-moves-out')
    })
    before = after
    return {
      outcome,
      table: sortRows(table.values()),
      seats: after.map((rows, i) => (online[i] ? rows : null)),
      fresh: { alice: visibleTo('alice'), bob: visibleTo('bob'), carol: visibleTo('carol'), anon: visibleTo(null) },
      states: [...new Set(states)],
    }
  })
}

// ---- the driver ----

const postSchema = z.object({ id: z.string(), author_id: z.string().optional(), visibility: z.enum(['public', 'friends']), body: z.string() })
type FriendsViewer = { uid: string | null; friends: string[] }
const COLLECTION = {
  friends: definePartyCollection({
    name: 'posts',
    key: 'id',
    schema: postSchema,
    ownerColumn: 'author_id',
    access: {
      read: (post, v: FriendsViewer) => or(eq(post.visibility, 'public'), eq(post.author_id, v.uid), inArray(post.author_id, v.friends)),
      insert: 'owner',
      update: 'owner',
      delete: 'owner',
    },
  }),
  owner: definePartyCollection({ name: 'posts', key: 'id', schema: postSchema, ownerColumn: 'author_id' }),
}

const auth = (req: Request) => {
  const token = bearer(req)
  return token ? { claims: { sub: token } } : null
}

type Seat = {
  uid: User | null
  online: boolean
  generation: number
  rows: Map<string, Post>
  cursor?: number
  seen: Set<number>
  errors: string[]
  leaks: string[]
  conn?: PartyDbConnection
}

// What TanStack DB does with each frame, on one socket.
function apply(seat: Seat, batch: SequencedBatch): void {
  if (batch.channel !== 'posts') return
  seat.seen.add(Number(batch.seq))
  seat.cursor = Math.max(seat.cursor ?? 0, Number(batch.seq))
  if (batch.reset) seat.rows.clear()
  for (const op of batch.ops) {
    const row = op.value as Post
    if (op.type === 'insert' && seat.rows.has(row.id)) seat.errors.push(`insert of a held key ${row.id} at seq ${batch.seq}`)
    if (op.type === 'update' && op.previousValue !== undefined && !seat.rows.has(row.id)) seat.leaks.push(`${seat.uid} got the prior row of ${row.id} at seq ${batch.seq}`)
    if (op.type === 'delete') seat.rows.delete(row.id)
    else seat.rows.set(row.id, { id: row.id as Key, author_id: row.author_id, visibility: row.visibility, body: row.body })
  }
}

async function drive(h: History, observe: (checkpoint: string, value: unknown) => void, mode: ReadMode) {
  const posts = COLLECTION[mode]
  const { engine, db } = memoryEngine()
  db.exec(`CREATE TABLE posts (id TEXT PRIMARY KEY, author_id TEXT NOT NULL, visibility TEXT NOT NULL, body TEXT NOT NULL)`)
  const graph = new Map<string, string[]>()
  const broken = new Set<string>()
  const seats: Seat[] = SEATS.map((uid) => ({ uid, online: false, generation: 0, rows: new Map(), seen: new Set(), errors: [], leaks: [] }))
  const makeCore = async () => {
    const core = new PartyDbCore({
      collections: [posts],
      adapter: new SqliteAdapter(engine, [posts]),
      broadcast: (message, audience) => {
        for (const seat of seats) {
          if (!seat.online) continue
          const reaches = audience === 'all' || (audience === 'authed' ? seat.uid !== null : 'uid' in audience && audience.uid === seat.uid)
          if (reaches) seat.conn!.send(message)
        }
      },
      auth: () => auth,
      connections: () => seats.filter((s) => s.online).map((s) => s.conn!),
      loadViewer: () => async ({ uid }) => {
        if (uid !== null && broken.has(uid)) throw new Error(`the friends service is down for ${uid}`)
        return { uid, friends: uid === null ? [] : [...(graph.get(uid) ?? [])] }
      },
    })
    await core.init()
    return core
  }
  const url = (since?: number) => `https://example.com/parties/main/room${since === undefined ? '' : `?since=${since}`}`
  const failure = (e: unknown) => (e instanceof Error ? `${e.name}: ${e.message}` : String(e))
  let core!: PartyDbCore
  const dial = async (i: number, fresh: boolean) => {
    const s = seats[i]!
    if (s.online) {
      s.online = false
      core.disconnect(s.conn!.id)
    }
    if (fresh) {
      s.rows.clear()
      s.cursor = undefined
    }
    s.generation++
    s.conn = {
      id: `seat${i}-${s.generation}`,
      send: (m) => apply(s, JSON.parse(m) as SequencedBatch),
      viewer: { uid: s.uid, roles: [] },
      loadSubscriptions: () => null,
      saveSubscriptions: () => {},
    }
    s.online = true
    await core.connect(s.conn, url(fresh ? undefined : s.cursor))
  }
  try {
    core = await makeCore()
    for (let i = 0; i < seats.length; i++) await dial(i, true)
  } catch (e) {
    observe('setup', failure(e))
    db.close()
    return
  }

  for (const [n, s] of h.entries()) {
    const at = (what: string) => `step ${n}: ${what}`
    try {
      if (s.kind === 'insert' || s.kind === 'update' || s.kind === 'delete') {
        const value: Record<string, unknown> = { id: s.key }
        if (s.kind === 'insert') {
          value.visibility = s.visibility
          value.body = ''
          if (s.author !== 'omit') value.author_id = s.author === 'self' ? s.actor : s.author
        } else if (s.kind === 'update') {
          if (s.field === 'visibility') value.visibility = s.visibility
          else if (s.field === 'author') value.author_id = s.to
          else value.body = `${(db.prepare(`SELECT body FROM posts WHERE id = ?`).get(s.key) as { body: string } | undefined)?.body ?? ''}+`
        }
        const body: WriteBatch[] = [{ channel: 'posts', ops: [{ type: s.kind, value }] }]
        const res = await core.handleWrite(
          new Request('https://example.com/parties/main/room', {
            method: 'POST',
            headers: s.actor === 'anon' ? {} : { authorization: `Bearer ${s.actor}` },
            body: JSON.stringify(body),
          }),
        )
        observe(at('outcome'), res.status)
        if (res.status === 200) {
          const ack = (await res.json()) as WriteAck
          const missed = seats
            .filter((seat) => seat.online && seat.uid === s.actor)
            .flatMap((seat, i) => ack.accepted.filter((a) => !seat.seen.has(Number(a.seq))).map((a) => `${seat.uid} socket ${i} never saw seq ${a.seq}`))
          observe(at('ack'), missed)
        }
      } else if (s.kind === 'host') {
        const value: Record<string, unknown> = { id: s.key, ...(s.field === 'author' ? { author_id: s.to } : { visibility: s.visibility }) }
        try {
          await core.commit([{ channel: 'posts', ops: [{ type: 'update', value }] }])
          observe(at('outcome'), 'ok')
        } catch (e) {
          observe(at('outcome'), e instanceof MissedUpdateError ? 'missing' : `error: ${String(e)}`)
        }
      } else if (s.kind === 'friends') {
        graph.set(s.uid, s.list)
        broken.delete(s.uid)
        await core.refreshViewer(s.uid)
      } else if (s.kind === 'break') {
        broken.add(s.uid)
        await core.refreshViewer(s.uid)
      } else if (s.kind === 'drop') {
        const seat = seats[s.seat]!
        if (seat.online) {
          seat.online = false
          core.disconnect(seat.conn!.id)
        }
      } else if (s.kind === 'dial') {
        await dial(s.seat, s.fresh)
      } else {
        core = await makeCore()
      }
    } catch (e) {
      observe(at('error'), failure(e))
    }
    observe(at('table'), sortRows(db.prepare(`SELECT id, author_id, visibility, body FROM posts`).all() as Post[]))
    observe(at('seats'), seats.map((seat) => (seat.online ? sortRows(seat.rows.values()) : null)))
    observe(at('apply errors'), seats.flatMap((seat) => seat.errors))
    observe(at('leaks'), seats.flatMap((seat) => seat.leaks))
    const fresh: Record<string, Post[] | string> = {}
    for (const who of [...USERS, 'anon'] as Actor[]) {
      const probe: Seat = { uid: who === 'anon' ? null : who, online: false, generation: 0, rows: new Map(), seen: new Set(), errors: [], leaks: [] }
      try {
        await core.connect((m) => apply(probe, JSON.parse(m) as SequencedBatch), url(), { uid: probe.uid, roles: [] })
        fresh[who] = sortRows(probe.rows.values())
      } catch (e) {
        fresh[who] = failure(e)
      }
    }
    observe(at('fresh'), fresh)
  }
  db.close()
}

function check(h: History, trace: ReadonlyArray<Observation>, expected: Expected): Verdict {
  const seen = new Map(trace.map((o) => [o.checkpoint, o.value]))
  const setup = differs('setup', 'the room serves every step', seen.get('setup'), undefined)
  if (setup) return setup
  for (const [n, want] of expected.entries()) {
    const at = (what: string) => `step ${n}: ${what}`
    const s = h[n]!
    const verdict =
      differs(at('error'), 'the room serves every step', seen.get(at('error')), undefined) ??
      (want.outcome === undefined ? undefined : differs(at('outcome'), 'write outcome', seen.get(at('outcome')), want.outcome)) ??
      (want.outcome === 200 ? differs(at('ack'), 'the ack reaches the writer', seen.get(at('ack')), []) : undefined) ??
      differs(at('table'), 'committed rows', seen.get(at('table')), want.table) ??
      differs(at('apply errors'), 'frames apply cleanly', seen.get(at('apply errors')), []) ??
      differs(at('leaks'), 'a frame carries no prior row the socket could not read', seen.get(at('leaks')), []) ??
      differs(at('seats'), 'a socket holds what its user may read', seen.get(at('seats')), want.seats, `after ${JSON.stringify(s)}`) ??
      differs(at('fresh'), 'a fresh connect holds what its user may read', seen.get(at('fresh')), want.fresh)
    if (verdict) return verdict
  }
  return pass
}

const LAW_LIMITS =
  'One collection, three users plus anonymous, two keys, five seats; hibernation is a new core over the same database; partyserver tags and the socket lifecycle are not exercised; no concurrent writers; the graph only changes together with refreshViewer, and a loader failure is one per user, not a timeout.'

const HOST_HANDS_OVER: ConstructedHistory<History> = {
  name: 'the host hands a post to a new owner',
  enters: ['row-changes-hands', 'row-moves-in', 'row-moves-out', 'write-committed'],
  build: () => [
    { kind: 'insert', actor: 'bob', key: 'p0', visibility: 'friends', author: 'omit' },
    { kind: 'host', key: 'p0', field: 'author', visibility: 'friends', to: 'carol' },
  ],
}
const WOKEN_ROOM: ConstructedHistory<History> = {
  name: 'a woken room serves a friend',
  enters: ['wake', 'write-committed', 'write-refused'],
  build: () => [
    { kind: 'friends', uid: 'carol', list: ['alice'] },
    { kind: 'wake' },
    { kind: 'insert', actor: 'alice', key: 'p1', visibility: 'friends', author: 'self' },
    { kind: 'update', actor: 'bob', key: 'p1', field: 'body', visibility: 'public', to: 'bob' },
  ],
}
const OFFLINE_THEN_SINCE: ConstructedHistory<History> = {
  name: 'unfriended while offline, then a ?since reconnect',
  enters: ['refresh-while-offline', 'reconnect-since', 'write-committed'],
  build: () => [
    { kind: 'friends', uid: 'bob', list: ['alice'] },
    { kind: 'insert', actor: 'alice', key: 'p0', visibility: 'friends', author: 'omit' },
    { kind: 'drop', seat: 1 },
    { kind: 'friends', uid: 'bob', list: [] },
    { kind: 'dial', seat: 1, fresh: false },
  ],
}
const PRIOR_ROW_LEAKED = {
  name: "a moved-in post carries its former owner's row",
  law: 'a frame carries no prior row the socket could not read',
  history: { constructed: HOST_HANDS_OVER.name },
  corrupt: (trace: ReadonlyArray<Observation>) => trace.map((o) => (o.checkpoint === 'step 1: leaks' ? { ...o, value: ['carol got the prior row of p0 at seq 2'] } : o)),
}
const FORBIDDEN_ACCEPTED = {
  name: 'a forbidden update is accepted',
  law: 'write outcome',
  history: { constructed: WOKEN_ROOM.name },
  corrupt: (trace: ReadonlyArray<Observation>) => trace.map((o) => (o.checkpoint === 'step 3: outcome' ? { ...o, value: 200 } : o)),
}

oracleProperty<History, Expected>({
  id: 'access-room-friends',
  law: {
    statement:
      "For every history of writes, host commits, friends changes with refreshViewer, reconnects and wakes in a room whose posts are read by cookbook 6's friends rule, each write gets the status cookbook 5 owes, the table holds exactly the committed rows, every live socket and every fresh connect holds exactly the posts its user may read under the current friends graph, frames apply without error and carry no prior row the socket could not read, an accepted write reaches the writer's sockets, and a user whose loadViewer throws holds no post until a load succeeds.",
    authority:
      'Cookbook 5 (owner writes, 401/403/409); cookbook 6 (loadViewer; a throw denies the user every row) and issue #33 Stage B (move-in, move-out, refreshViewer); docs/architecture.md §8 (a ?since reconnect converges), §16 (missing-row), §17 (a row changing hands).',
    limits: LAW_LIMITS,
  },
  owns: ['src/server/access.ts', 'src/server/read-rules.ts'],
  histories: {
    arbitrary: history,
    runs: 120,
    fixedSeeds: [7],
    states: ['write-committed', 'write-refused', 'row-moves-in', 'row-moves-out', 'row-changes-hands', 'refresh-while-offline', 'reconnect-since', 'wake', 'loader-failed'],
    constructed: [
      OFFLINE_THEN_SINCE,
      {
        name: "bob's friends service fails, then recovers",
        enters: ['loader-failed', 'row-moves-out', 'row-moves-in', 'write-committed'],
        build: () => [
          { kind: 'friends', uid: 'bob', list: ['alice'] },
          { kind: 'insert', actor: 'alice', key: 'p0', visibility: 'public', author: 'self' },
          { kind: 'insert', actor: 'alice', key: 'p1', visibility: 'friends', author: 'self' },
          { kind: 'break', uid: 'bob' },
          { kind: 'drop', seat: 1 },
          { kind: 'dial', seat: 1, fresh: false },
          { kind: 'friends', uid: 'bob', list: ['alice'] },
        ],
      },
      {
        name: 'a public post turns friends-only under a stranger',
        enters: ['row-moves-out', 'write-committed'],
        build: () => [
          { kind: 'insert', actor: 'alice', key: 'p0', visibility: 'public', author: 'self' },
          { kind: 'update', actor: 'alice', key: 'p0', field: 'visibility', visibility: 'friends', to: 'alice' },
        ],
      },
      {
        name: 'a befriending moves a post in',
        enters: ['row-moves-in', 'write-committed'],
        build: () => [
          { kind: 'insert', actor: 'carol', key: 'p1', visibility: 'friends', author: 'omit' },
          { kind: 'friends', uid: 'bob', list: ['carol'] },
        ],
      },
      HOST_HANDS_OVER,
      WOKEN_ROOM,
    ],
  },
  model: (h) => model(h, 'friends'),
  reached: (_h, _trace, expected) => [...new Set(expected.flatMap((s) => s.states))],
  driver: (h, observe) => drive(h, observe, 'friends'),
  check,
  calibrations: [
    {
      name: 'a stranger is sent a friends-only post',
      law: 'a socket holds what its user may read',
      history: { constructed: 'a public post turns friends-only under a stranger' },
      // carol's socket (seat 2) holds what alice's (seat 0) holds: the friends-only post
      corrupt: (trace) =>
        trace.map((o) => {
          if (o.checkpoint !== 'step 1: seats') return o
          const seats = o.value as (Post[] | null)[]
          return { ...o, value: seats.map((rows, i) => (i === 2 ? seats[0]! : rows)) }
        }),
    },
    FORBIDDEN_ACCEPTED,
    PRIOR_ROW_LEAKED,
  ],
})

oracleProperty<History, Expected>({
  id: 'access-room-owner',
  law: {
    statement:
      "For every history of writes, host commits, reconnects and wakes in a room whose posts are fully private by ownerColumn, each write gets the status cookbook 5 owes, the table holds exactly the committed rows, every live socket and every fresh connect holds exactly its user's own posts, frames apply without error and carry no prior row the socket could not read, and an accepted write reaches the writer's sockets. A failing loadViewer changes nothing, because a string policy never calls it.",
    authority: 'Cookbook 5 (ownerColumn alone is owner on all four verbs; 401/403/409); docs/architecture.md §8, §16, §17 (a row changing hands reaches both owners).',
    limits: LAW_LIMITS,
  },
  owns: ['src/server/access.ts'],
  histories: {
    arbitrary: history,
    runs: 120,
    fixedSeeds: [7],
    states: ['write-committed', 'write-refused', 'row-moves-in', 'row-moves-out', 'row-changes-hands', 'reconnect-since', 'wake'],
    measured: ['refresh-while-offline'],
    constructed: [HOST_HANDS_OVER, WOKEN_ROOM, { ...OFFLINE_THEN_SINCE, enters: ['reconnect-since', 'write-committed'] }],
  },
  model: (h) => model(h, 'owner'),
  reached: (_h, _trace, expected) => [...new Set(expected.flatMap((s) => s.states))],
  driver: (h, observe) => drive(h, observe, 'owner'),
  check,
  calibrations: [
    {
      name: 'the old owner keeps a post that changed hands',
      law: 'a socket holds what its user may read',
      history: { constructed: HOST_HANDS_OVER.name },
      // bob's socket (seat 1) still holds p0 after the host gave it to carol
      corrupt: (trace) =>
        trace.map((o) => {
          if (o.checkpoint !== 'step 1: seats') return o
          const seats = o.value as (Post[] | null)[]
          return { ...o, value: seats.map((rows, i) => (i === 1 ? seats[2]! : rows)) }
        }),
    },
    FORBIDDEN_ACCEPTED,
    PRIOR_ROW_LEAKED,
  ],
})
