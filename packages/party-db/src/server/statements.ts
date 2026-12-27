// The SQL the two SQLite-dialect adapters share. Pure builders: given a plan and
// a WriteEvent they return `{ sql, binds }` (and a decode recipe) WITHOUT touching
// any engine — so the embedded adapter can run them one-by-one inside its
// interactive transaction, and the D1 adapter can pack them all into one up-front
// `batch()`.
//
// Two families live here:
//   - CRUD builders (`structuredStmt` / `blobStmt`) + `resolveStructured`: the
//     insert/update/delete text the embedded adapter used to inline, unchanged.
//   - `resolvedOpJsonExpr`: the piece the embedded adapter never needed. D1 has no
//     interactive transaction, so it cannot decode a RETURNING row in JS and then
//     INSERT the resolved-op JSON — the two would be different statements. Instead
//     the oplog INSERT assembles that JSON *in SQL*, reading back the row the
//     batch's earlier CRUD statement just wrote. This builder emits that per-op
//     expression, generated from the same `kinds` map `decodeRow` reads.
//
// Injection-safety is unchanged from the embedded adapter: every value is bound
// with `?`, every identifier comes from the schema allowlist (assertIdent), never
// from the payload's keys.

import type { SequencedBatch, SliceValue, WriteEvent } from '../protocol.ts'
import type { PartyCollection } from '../schema.ts'
import { MissedUpdateError } from './persistence.ts'
import { assertIdent, canHoldUid, columnsOf, decodeRow, encode, kindsOf, type ColumnKind, type ColumnSpec } from './columns.ts'

export type StructuredPlan = {
  kind: 'structured'
  name: string
  key: string
  cols: ColumnSpec[] // every column a write may name
  kinds: Map<string, ColumnKind> // the columns a read keeps: no `serverOnly` ones
  snapshot: boolean
  sliceBy?: string
}
export type BlobPlan = { kind: 'blob'; name: string; key: string; snapshot: boolean; sliceBy?: undefined }
export type Plan = StructuredPlan | BlobPlan

// Read each collection into its persistence plan: a schema we can introspect →
// structured CRUD against your real columns; otherwise the schema-agnostic blob
// store (embedded only — the D1 adapter rejects blob plans at init). Identifiers
// are validated here, once, at construction.
export function buildPlans(collections: PartyCollection<any>[]): Map<string, Plan> {
  const plans = new Map<string, Plan>()
  for (const c of collections) {
    const name = assertIdent(c.name)
    const key = assertIdent(c.key)
    const cols = columnsOf(c.schema)
    const sent = cols?.filter((col) => !c.serverOnly?.includes(col.name))
    const snapshot = c.snapshot !== false
    const sliceBy = c.sliceBy === undefined ? undefined : sliceColumn(c, cols)
    plans.set(
      name,
      cols && sent
        ? { kind: 'structured', name, key, cols, kinds: kindsOf(sent, key), snapshot, sliceBy }
        : { kind: 'blob', name, key, snapshot },
    )
  }
  return plans
}

// A slice is read with `WHERE "<sliceBy>" = ?` and matched through `idOf`, so the
// column has to be one of the table's real columns, holding a string or a number.
function sliceColumn(c: PartyCollection<any>, cols: ColumnSpec[] | null): string {
  const name = assertIdent(c.sliceBy!)
  const col = cols?.find((spec) => spec.name === name)
  if (c.snapshot === false) throw new Error(`collection "${c.name}" sets sliceBy, which already skips the connect-time load: drop snapshot: false`)
  if (!cols) throw new Error(`collection "${c.name}" sets sliceBy, which needs a schema to name its columns`)
  if (!col) throw new Error(`collection "${c.name}" names sliceBy "${name}", which its schema does not declare`)
  if (!canHoldUid(col)) throw new Error(`collection "${c.name}" names sliceBy "${name}", which its schema types as ${col.tag}; declare it as a string or a number`)
  return name
}

// The plans one snapshot covers: on connect, every declared collection except the
// sliced ones, which load by subscription (architecture §18); otherwise just the
// one a client subscribed to. A name the room doesn't serve selects nothing, so
// the adapter reads no tables at all.
export function snapshotPlans(plans: Map<string, Plan>, channel?: string): Plan[] {
  if (channel === undefined) return [...plans.values()].filter((p) => p.sliceBy === undefined)
  const plan = plans.get(channel)
  return plan ? [plan] : []
}

// The `WHERE` that narrows a snapshot read to one slice, or nothing for the whole
// table. The column comes from the plan, never from the frame.
export function sliceFilter(plan: StructuredPlan, slice: SliceValue | undefined): Statement {
  if (slice === undefined || plan.sliceBy === undefined) return { sql: '', binds: [] }
  return { sql: ` WHERE "${plan.sliceBy}" = ?`, binds: [slice] }
}

// A snapshot batch: `reset` replaces what the client holds, `ready` says the reply
// is complete. A collection declared `snapshot: false` (architecture §8) gets one
// with no rows, so the client still turns ready and its next reconnect is a
// `?since` delta.
export function snapshotBatch(plan: Plan, seq: number, rows: Record<string, unknown>[] = []): SequencedBatch {
  return { channel: plan.name, seq, ops: rows.map((value) => ({ type: 'insert', value })), ready: true, reset: true }
}

// The `AND` that narrows an `_oplog` replay the way `snapshotPlans` narrows a
// snapshot: to the one channel asked for, or else to every channel but the sliced
// ones. Channel names are bound, never spliced.
export function replayFilter(plans: Map<string, Plan>, channel?: string): Statement {
  if (channel !== undefined) return { sql: ' AND channel = ?', binds: [channel] }
  const sliced = [...plans.values()].filter((p) => p.sliceBy !== undefined).map((p) => p.name)
  if (!sliced.length) return { sql: '', binds: [] }
  return { sql: ` AND channel NOT IN (${sliced.map(() => '?').join(', ')})`, binds: sliced }
}

// The epoch: a random id for one life of the `_oplog`, kept in the log itself at seq 0,
// which no write is ever given. A wiped log gets a new one at the next boot. Every other
// statement on the log must leave that row out: read as an entry, it would put the
// window's floor at 0, and a compaction that took it would reload every client.
const EPOCH_SEQ = 0
export const epochInsertStmt = (): Statement => ({
  sql: `INSERT INTO _oplog (seq, channel, ops) VALUES (${EPOCH_SEQ}, '_epoch', ?) ON CONFLICT DO NOTHING`,
  binds: [JSON.stringify(crypto.randomUUID().slice(0, 8))],
})
export const EPOCH_READ = `SELECT ops FROM _oplog WHERE seq = ${EPOCH_SEQ}`

// Trim the log to its newest `retention` seqs.
export const compactStmt = (retention: number): Statement => ({
  sql: `DELETE FROM _oplog WHERE seq > ${EPOCH_SEQ} AND seq <= (SELECT MAX(seq) FROM _oplog) - ?`,
  binds: [retention],
})

// The oldest and newest seq the log holds. Two subqueries, because SQLite walks the whole
// table for a MIN and a MAX in one select, and D1 bills each row.
export const WINDOW_READ = `SELECT (SELECT MIN(seq) FROM _oplog WHERE seq > ${EPOCH_SEQ}) AS oldest, (SELECT MAX(seq) FROM _oplog) AS newest`

// Whether the log can replay everything after `since`. Not when the next entry was
// compacted away, and not when `since` is past the newest one: the log has been wiped or
// restored since that cursor was earned.
export function canReplay(since: number, window: { oldest?: unknown; newest?: unknown } | undefined): boolean {
  const oldest = Number(window?.oldest ?? 0)
  return since <= Number(window?.newest ?? 0) && !(oldest > 0 && since + 1 < oldest)
}

export type Statement = { sql: string; binds: unknown[] }

// CRUD against your real columns for one structured op. `insert`/`update`/`delete`
// are distinct statements (not a blanket upsert) so the database's own constraints
// get to accept or reject. insert/update use RETURNING * to hand back the resolved
// row (defaults, serials, generated columns); delete needs no read.
//
// `enc` is the value codec: the default SQLite `encode` (booleans → 0/1, json →
// text). The PG adapter passes `pgEncode` instead (native booleans, json as text
// PG casts) — the ONE dialect difference on the bind side. Identifiers and SQL
// shape are engine-agnostic; the `?` placeholders are rewritten to `$1…$n` by
// `toPg` for PG.
export function structuredStmt(plan: StructuredPlan, op: WriteEvent, enc: (v: unknown) => unknown = encode): Statement {
  const row = op.value as Record<string, unknown>
  const table = plan.name

  if (op.type === 'delete') {
    return { sql: `DELETE FROM "${table}" WHERE "${plan.key}" = ?`, binds: [enc(row[plan.key])] }
  }

  if (op.type === 'update') {
    // SET only the columns the client actually sent (from the allowlist, not the
    // payload keys), keyed by the PK. Untouched columns keep their value.
    const set = plan.cols.filter((c) => c.name !== plan.key && row[c.name] !== undefined)
    return set.length
      ? {
          sql: `UPDATE "${table}" SET ${set.map((c) => `"${c.name}" = ?`).join(', ')} WHERE "${plan.key}" = ? RETURNING *`,
          binds: [...set.map((c) => enc(row[c.name])), enc(row[plan.key])],
        }
      : // a no-op update (only the key present): just read the current row back.
        { sql: `SELECT * FROM "${table}" WHERE "${plan.key}" = ?`, binds: [enc(row[plan.key])] }
  }

  // insert: name only the columns present in the payload, so columns the client
  // omitted fall to the DB's defaults / serials — and RETURNING hands those back.
  const cols = plan.cols.filter((c) => row[c.name] !== undefined)
  return {
    sql: `INSERT INTO "${table}" (${cols.map((c) => `"${c.name}"`).join(', ')}) VALUES (${cols.map(() => '?').join(', ')}) RETURNING *`,
    binds: cols.map((c) => enc(row[c.name])),
  }
}

// Read the rows for a set of keys, in chunks of at most `size` binds per
// statement (D1 allows 100; SQLite and Postgres allow far more). The key column
// comes from the plan's allowlist; every key is bound.
export function readRowsStmts(
  plan: Plan,
  keys: unknown[],
  size: number,
  enc: (v: unknown) => unknown = encode,
): Statement[] {
  const out: Statement[] = []
  for (let i = 0; i < keys.length; i += size) {
    const chunk = keys.slice(i, i + size)
    const marks = chunk.map(() => '?').join(', ')
    out.push(
      plan.kind === 'structured'
        ? { sql: `SELECT * FROM "${plan.name}" WHERE "${plan.key}" IN (${marks})`, binds: chunk.map((k) => enc(k)) }
        : { sql: `SELECT data FROM "${plan.name}" WHERE k IN (${marks})`, binds: chunk.map((k) => String(k)) },
    )
  }
  return out
}

// Rewrite a `?`-placeholder statement (what the builders emit) into Postgres'
// `$1…$n` positional form. Our builders only ever emit `?` as a value placeholder
// — every value is bound, never inlined, and identifiers are double-quoted — so a
// straight left-to-right substitution is exact (no `?` hides inside a literal).
export function toPg(sql: string): string {
  let i = 0
  return sql.replace(/\?/g, () => `$${++i}`)
}

// v0 blob store: one JSON row per PK. The caller passes the whole document —
// `SqliteAdapter.applyBlobOp` merges an update's changed keys before calling here.
export function blobStmt(plan: BlobPlan, op: WriteEvent): Statement {
  const row = op.value as Record<string, unknown>
  const key = String(row[plan.key])
  if (op.type === 'delete') {
    return { sql: `DELETE FROM "${plan.name}" WHERE k = ?`, binds: [key] }
  }
  return {
    sql: `INSERT INTO "${plan.name}" (k, data) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET data = excluded.data`,
    binds: [key, JSON.stringify(row)],
  }
}

// Turn the rows a structured statement returned into the resolved op. insert and
// update decode the RETURNING row (defaults/serials applied); a delete echoes the
// sent value; an update that returned no row throws `MissedUpdateError` (§16).
//
// `dec` decodes a RETURNING row → its schema shape; the default is the SQLite
// `decodeRow`. The PG adapter passes `pgDecodeRow` (native booleans, json already
// parsed by the driver).
export function resolveStructured(
  plan: StructuredPlan,
  op: WriteEvent,
  rows: Record<string, unknown>[],
  dec: (row: Record<string, unknown>, kinds: Map<string, ColumnKind>) => Record<string, unknown> = decodeRow,
): WriteEvent {
  const row = op.value as Record<string, unknown>
  if (op.type === 'delete') return { type: 'delete', value: row }
  if (op.type === 'update') {
    const resolved = rows[0]
    if (!resolved) throw new MissedUpdateError(plan.name, row[plan.key])
    return { type: 'update', value: dec(resolved, plan.kinds), previousValue: op.previousValue }
  }
  return { type: 'insert', value: dec(rows[0], plan.kinds) }
}

// Aborts D1's batch when an update's row doesn't exist (§16), since D1 has no
// interactive transaction to check it in JS. Run this immediately before the
// UPDATE, in the same `batch()`.
//
// It inserts nothing while the row exists — the WHERE yields no row, so no seq is
// burned — and violates `_oplog.channel NOT NULL` when it doesn't, rolling the
// batch back. Every real write binds a channel, so that violation has one cause.
export function updateGuardStmt(plan: StructuredPlan, op: WriteEvent): Statement {
  const row = op.value as Record<string, unknown>
  return {
    sql: `INSERT INTO _oplog (channel, ops) SELECT NULL, NULL WHERE NOT EXISTS (SELECT 1 FROM "${plan.name}" WHERE "${plan.key}" = ?)`,
    binds: [encode(row[plan.key])],
  }
}

// D1 wraps SQLite's message in its own `D1_ERROR: …`, so match, don't compare.
export const MISSED_UPDATE_GUARD_ERROR = 'NOT NULL constraint failed: _oplog.channel'

// The SQL mirror of `decode` for one column, as a `json_object` value expression:
//   - boolean: the stored 0/1 (or NULL) → a JSON true/false/null via json(); a bare
//     0/1 would embed as a number, and "true" as a string — both wrong.
//   - json:    json(col) re-parses the stored JSON text so it embeds as the object
//     it is, not a double-encoded string. json(NULL) is NULL → JSON null.
//   - scalar:  the bare column; json_object types it (text→string, int→number,
//     NULL→null) exactly as `decode`'s passthrough would.
function columnJsonExpr(col: ColumnSpec): string {
  const id = `"${col.name}"`
  if (col.kind === 'boolean') return `json(CASE WHEN ${id} IS NULL THEN 'null' WHEN ${id} = 0 THEN 'false' ELSE 'true' END)`
  if (col.kind === 'json') return `json(${id})`
  return id
}

// One op's resolved-op JSON, assembled in SQL for the oplog INSERT. Returns the
// expression text plus its binds, to be dropped into a `json_array(...)`.
//
// insert/update read the row back from the table by key and shape it with the
// schema's columns; delete's value is the sent row, known up front. The read-back
// always finds its row (the insert just wrote it; `updateGuardStmt` aborted a
// missing update), so the COALESCE is a well-formedness backstop, not a semantic.
//
// The outer json() is load-bearing: the JSON subtype does not survive the
// scalar-subquery boundary, so each element is re-parsed. Bind order matches the
// `?`s left-to-right: [previousValue?, key, fallback] for insert/update; [sentOp]
// for delete.
export function resolvedOpJsonExpr(plan: StructuredPlan, op: WriteEvent): { expr: string; binds: unknown[] } {
  const row = op.value as Record<string, unknown>

  if (op.type === 'delete') {
    return { expr: 'json(?)', binds: [JSON.stringify({ type: 'delete', value: row })] }
  }

  const hasPrev = op.type === 'update' && op.previousValue !== undefined
  const valueObj = `json_object(${plan.cols.filter((c) => plan.kinds.has(c.name)).map((c) => `'${c.name}', ${columnJsonExpr(c)}`).join(', ')})`
  const objectPairs = [
    `'type', '${op.type}'`,
    `'value', ${valueObj}`,
    ...(hasPrev ? [`'previousValue', json(?)`] : []),
  ].join(', ')
  const subquery = `SELECT json_object(${objectPairs}) FROM "${plan.name}" WHERE "${plan.key}" = ?`
  const fallback: WriteEvent = { type: op.type, value: row, ...(hasPrev ? { previousValue: op.previousValue } : {}) }

  return {
    expr: `json(COALESCE((${subquery}), ?))`,
    binds: [...(hasPrev ? [JSON.stringify(op.previousValue)] : []), encode(row[plan.key]), JSON.stringify(fallback)],
  }
}

// The oplog append for one channel-batch: `json_array(...)` over the per-op
// expressions, RETURNING the AUTOINCREMENT seq the batch was assigned. Binds are
// [channel, ...each op's binds in order].
export function oplogInsertStmt(channel: string, ops: WriteEvent[], plan: StructuredPlan): Statement {
  const exprs = ops.map((op) => resolvedOpJsonExpr(plan, op))
  return {
    sql: `INSERT INTO _oplog (channel, ops) VALUES (?, json_array(${exprs.map((e) => e.expr).join(', ')})) RETURNING seq`,
    binds: [channel, ...exprs.flatMap((e) => e.binds)],
  }
}
