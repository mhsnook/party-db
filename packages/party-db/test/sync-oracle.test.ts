// What a room owes its clients, whatever the network does, judged by a model that
// shares no code with src/. The first law is about where everyone ends up, the second
// about what travels on the way.
//
// A failure prints the shortest history that still fails, and a `Replay:` command.

import { differs, oracleProperty, pass, type Observation } from '@tanstack/oracles'
import fc from 'fast-check'
import type { SequencedBatch } from '../src/protocol.ts'
import type { VerbAccess } from '../src/schema.ts'
import { DELTA, IN_FLIGHT, MOVED, ROLES, simulate, TRIMMED, USERS, WOKE, type Action, type History, type Row, type Settled, type Table, type User } from './helpers/simulated-room.ts'

// The read rules of docs/architecture.md §17, for a signed-in user.
function mayRead(rule: VerbAccess, row: Pick<Row, 'owner'>, user: User): boolean {
  if (rule === 'public' || rule === 'authed') return true
  if (rule === 'none') return false
  const grant = rule === 'owner' ? { owner: true } : rule
  const holdsRole = 'roles' in grant && !!grant.roles?.some((role) => ROLES[user].includes(role))
  return holdsRole || (!!grant.owner && row.owner === user)
}

const table = fc.constantFrom<Table>('comments', 'comments', 'notes')
const user = fc.constantFrom(...USERS)
const id = fc.constantFrom('1', '2', '3', '4')
const thread = fc.constantFrom('A', 'B', 'C')
const watched = fc.option(thread, { freq: 4 })
const frames = fc.integer({ min: 1, max: 9 })
const does = <K extends Action['do']>(name: K) => fc.constant(name)

const action: fc.Arbitrary<Action> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ do: does('insert'), table, id, thread, owner: user }) },
  { weight: 2, arbitrary: fc.record({ do: does('edit'), table, id }) },
  { weight: 2, arbitrary: fc.record({ do: does('reassign'), table, id, owner: user }) },
  { weight: 1, arbitrary: fc.record({ do: does('remove'), table, id }) },
  { weight: 1, arbitrary: fc.record({ do: does('move'), table, id, thread }) },
  { weight: 1, arbitrary: fc.record({ do: does('userInsert'), user, table, thread }) },
  { weight: 1, arbitrary: fc.record({ do: does('userEdit'), user, table, id }) },
  { weight: 1, arbitrary: fc.record({ do: does('userRemove'), user, table, id }) },
  { weight: 4, arbitrary: fc.record({ do: does('open'), user, table, thread: watched }) },
  { weight: 1, arbitrary: fc.record({ do: does('close'), user, table, thread: watched }) },
  { weight: 3, arbitrary: fc.record({ do: does('dial'), user }) },
  { weight: 1, arbitrary: fc.record({ do: does('drop'), user }) },
  { weight: 5, arbitrary: fc.record({ do: does('send'), user, frames }) },
  { weight: 5, arbitrary: fc.record({ do: does('receive'), user, frames }) },
  { weight: 1, arbitrary: fc.record({ do: does('hibernate') }) },
)
const moderators = fc.tuple(fc.constant('moderator'))
const read: fc.Arbitrary<VerbAccess> = fc.oneof(
  { weight: 4, arbitrary: fc.constantFrom('public', 'authed', 'owner', 'none') },
  { weight: 1, arbitrary: fc.record({ roles: moderators }) },
  { weight: 1, arbitrary: fc.record({ owner: fc.constant(true), roles: moderators }) },
)
const history: fc.Arbitrary<History> = fc.record({
  reads: fc.record({ comments: read, notes: read }),
  oplogRetention: fc.constantFrom(0, 3, 8),
  actions: fc.array(action, { maxLength: 80, size: 'max' }),
})

const everything = { comments: 'public', notes: 'public' } as const
const online = (who: User): Action[] => [
  { do: 'dial', user: who },
  { do: 'send', user: who, frames: 9 },
  { do: 'receive', user: who, frames: 9 },
  { do: 'send', user: who, frames: 9 },
  { do: 'receive', user: who, frames: 9 },
]
const watching = (...threads: string[]): Action[] => threads.map((t) => ({ do: 'open', user: 'ann', table: 'comments', thread: t }))
const comment = (rowId: string, t: string): Action => ({ do: 'insert', table: 'comments', id: rowId, thread: t, owner: 'ann' })
// ann holds comment 1, in thread A, and then her socket drops
const annAway = (...threads: string[]): Action[] => [...watching(...threads), ...online('ann'), comment('1', 'A'), { do: 'receive', user: 'ann', frames: 9 }, { do: 'drop', user: 'ann' }]

// leaves room for the prefix within the longest history the arbitrary makes
const tail = (g: History) => g.actions.slice(0, 40)

const states = [DELTA, TRIMMED, MOVED, WOKE, IN_FLIGHT]
const constructed = [
  {
    name: 'an edit while away',
    enters: [DELTA],
    build: (g: History): History => ({ ...g, reads: everything, oplogRetention: 0, actions: [...annAway('A'), { do: 'edit', table: 'comments', id: '1' }, ...online('ann'), ...tail(g)] }),
  },
  {
    name: 'away for longer than the oplog',
    enters: [TRIMMED],
    build: (g: History): History => ({
      ...g,
      reads: everything,
      oplogRetention: 3,
      actions: [...annAway('A'), { do: 'remove', table: 'comments', id: '1' }, ...['2', '3', '4'].map((n) => comment(n, 'A')), ...online('ann'), ...tail(g)],
    }),
  },
  {
    name: 'a row moved while away',
    enters: [MOVED],
    build: (g: History): History => ({
      ...g,
      reads: everything,
      oplogRetention: 0,
      actions: [...annAway('B', 'A'), { do: 'move', table: 'comments', id: '1', thread: 'B' }, ...online('ann'), ...tail(g)],
    }),
  },
  {
    name: 'a wake between writes',
    enters: [WOKE],
    build: (g: History): History => ({ ...g, reads: everything, actions: [...watching('A'), ...online('ann'), { do: 'hibernate' }, comment('1', 'A'), ...tail(g)] }),
  },
  {
    name: 'a drop mid-answer',
    enters: [IN_FLIGHT],
    build: (g: History): History => ({
      ...g,
      actions: [...watching('A'), ...online('ann'), comment('1', 'A'), { do: 'edit', table: 'comments', id: '1' }, { do: 'receive', user: 'ann', frames: 1 }, { do: 'drop', user: 'ann' }, ...tail(g)],
    }),
  },
]

const moveWhileAway = (threads: [string, string], ...moves: Action[]): History => ({
  reads: everything,
  oplogRetention: 0,
  actions: [...annAway(...threads), ...moves],
})
const to = (t: string): Action => ({ do: 'move', table: 'comments', id: '1', thread: t })
const ownerChange: History = {
  reads: { comments: 'owner', notes: 'owner' },
  oplogRetention: 0,
  actions: [...annAway('A'), { do: 'reassign', table: 'comments', id: '1', owner: 'bob' }],
}
const annDoes = (...actions: Action[]): Action[] => [...actions, { do: 'send', user: 'ann', frames: 9 }, { do: 'receive', user: 'ann', frames: 9 }]
const show = (what: 'open' | 'close', t: string): Action => ({ do: what, user: 'ann', table: 'comments', thread: t })
// comment 1 goes while nobody watches thread A, and the oplog forgets it, so reopening A
// takes a snapshot. Then it comes back in B, which catches up from its cursor.
const recreatedAfterReload: History = {
  reads: everything,
  oplogRetention: 3,
  actions: [
    ...watching('A', 'B'),
    ...online('ann'),
    ...annDoes(comment('1', 'A')),
    ...annDoes(show('close', 'A')),
    { do: 'remove', table: 'comments', id: '1' },
    ...annDoes(comment('2', 'B'), comment('3', 'B'), comment('4', 'B')),
    ...annDoes(show('open', 'A')),
    ...annDoes(show('close', 'B')),
    comment('1', 'B'),
    ...annDoes(show('open', 'B')),
  ],
}
const fixed = [
  { name: 'a move, answered after the thread it left', history: moveWhileAway(['A', 'B'], to('B')) },
  { name: 'a move, answered before the thread it left', history: moveWhileAway(['B', 'A'], to('B')) },
  { name: 'a move there and back', history: moveWhileAway(['A', 'B'], to('B'), to('A')) },
  { name: 'a move there and back, the other thread first', history: moveWhileAway(['B', 'A'], to('B'), to('A')) },
  { name: 'a row given away while its owner is away', history: ownerChange },
  { name: 'a row re-created elsewhere after its old thread reloaded', history: recreatedAfterReload },
]
const histories = { arbitrary: history, runs: 150, fixedSeeds: [1], bases: 3, states, constructed, fixed }

const settledOf = (trace: readonly Observation[]) => trace.find((o) => o.checkpoint === 'settled')?.value as Settled | undefined

oracleProperty<History, Settled['queries']>({
  id: 'sync.converges',
  owns: ['src/client/scopes.ts', 'src/client/slices.ts', 'src/client/apply.ts', 'src/server/slices.ts', 'src/server/access.ts'],
  law: {
    statement: 'Once every client is connected and the network is quiet, each live query shows exactly the stored rows that match it and that its user may read.',
    authority: 'docs/architecture.md §8 (reconnect), §17 (access policies), §18 (slices)',
    limits: 'SQLite only. Says nothing about what a query shows on the way, or whether a write should have been accepted. No identity changes, and no room that loses its storage (#83).',
  },
  histories,
  model: (plan, trace) => {
    const settled = settledOf(trace)
    if (!settled) return []
    return settled.queries.map(({ user, table, thread }) => ({
      user,
      table,
      thread,
      rows: settled.database[table].filter((row) => (thread === null || row.thread === thread) && mayRead(plan.reads[table], row, user)),
    }))
  },
  driver: async (plan, observe) => {
    observe('settled', await simulate(plan, { reach: (state) => observe('reach', state) }))
  },
  check: (_plan, trace, expected) => differs('settled', 'queries show the stored rows', settledOf(trace)?.queries, expected) ?? pass,
  calibrations: [
    {
      name: 'a query missing a row',
      law: 'queries show the stored rows',
      history: { fixed: 'a move, answered after the thread it left' },
      corrupt: (trace) => editSettled(trace, (queries) => queries.map((q) => ({ ...q, rows: q.rows.slice(1) }))),
    },
    {
      name: 'a former owner keeping the row',
      law: 'queries show the stored rows',
      history: { fixed: 'a row given away while its owner is away' },
      corrupt: (trace) => editSettled(trace, (queries, database) => queries.map((q) => ({ ...q, rows: database[q.table] }))),
    },
  ],
})

function editSettled(trace: readonly Observation[], edit: (queries: Settled['queries'], database: Settled['database']) => Settled['queries']): Observation[] {
  return trace.map((o) => {
    if (o.checkpoint !== 'settled') return o
    const settled = o.value as Settled
    return { ...o, value: { ...settled, queries: edit(settled.queries, settled.database) } }
  })
}

type Sent = { user: User; table: Table; rows: Pick<Row, 'owner'>[] }
const rowsIn = (batch: SequencedBatch) => batch.ops.flatMap((op) => [op.value, ...(op.previousValue ? [op.previousValue] : [])]) as Row[]
const sentOf = (trace: readonly Observation[]) => trace.filter((o) => o.checkpoint === 'sent').map((o) => o.value as Sent)

oracleProperty<History, Sent[]>({
  id: 'sync.private',
  owns: ['src/server/access.ts', 'src/server/slices.ts'],
  law: {
    statement: 'No frame carries a row, or an earlier version of a row, that the user it is sent to may not read.',
    authority: 'docs/architecture.md §17 (access policies)',
    limits: 'SQLite only. Checks frames on the socket, not the answer to a POST, and whole rows, not serverOnly columns.',
  },
  histories,
  model: (plan, trace) => sentOf(trace).map((sent) => ({ ...sent, rows: sent.rows.filter((row) => mayRead(plan.reads[sent.table], row, sent.user)) })),
  driver: async (plan, observe) => {
    await simulate(plan, {
      reach: (state) => observe('reach', state),
      frame: (user, batch) => observe('sent', { user, table: batch.channel, rows: rowsIn(batch) }),
    })
  },
  check: (_plan, trace, expected) => differs('sent', 'frames carry readable rows', sentOf(trace), expected) ?? pass,
  calibrations: [
    {
      name: "someone else's row in a frame",
      law: 'frames carry readable rows',
      history: { fixed: 'a row given away while its owner is away' },
      corrupt: (trace) => trace.map((o) => (o.checkpoint === 'sent' ? { ...o, value: { ...(o.value as Sent), rows: [{ owner: 'bob' }], user: 'ann' } } : o)),
    },
  ],
})
