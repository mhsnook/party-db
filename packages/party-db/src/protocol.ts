// The wire contract. Deliberately tiny — this is the only thing that travels.
//
// A `WriteEvent` is *exactly* what TanStack DB's sync `write()` accepts
// (`Omit<ChangeMessage, 'key'>`): the collection derives the key from `value`
// via its own getKey, so we never put a key on the wire.

import type { ChangeMessage } from '@tanstack/db'

// One directive against one row. `T` mirrors `ChangeMessage`'s own `object`
// constraint — rows are records, never primitives.
export type WriteEvent<T extends object = Record<string, unknown>> = Omit<
  ChangeMessage<T>,
  'key'
>

// One begin()/commit() window for a single collection ("channel" === table name).
// Producers mint these; in trusting mode they are also what travels down.
export type WriteBatch<T extends object = Record<string, unknown>> = {
  channel: string
  ops: WriteEvent<T>[]
}

// The ordering token = the authority's OWN commit-log position. Opaque, but
// monotonically comparable within a channel.
//   - Durable Object: an integer (the _oplog AUTOINCREMENT rowid)
//   - Postgres: a WAL LSN (string)
// Hence not just `number`. See docs/unspecified.md → "seq is a commit-log cursor".
export type Cursor = number | string

// What a client sends as `since`: its cursor, and the epoch it was earned under. A room
// whose storage was wiped counts its seqs from 1 again, so the same seq names a different
// place in the new log (docs/architecture.md §8). A bare cursor carries no epoch.
export const sinceFrom = (epoch: string | undefined, cursor: Cursor): Cursor => (epoch === undefined ? cursor : `${epoch}.${cursor}`)

// The integer seq and epoch in a `since`, or null when it holds no seq we can use.
export function parseSince(since: unknown): { epoch?: string; seq: number } | null {
  const [, epoch, seq] = /^(?:(.*)\.)?(\d+)$/s.exec(String(since)) ?? []
  return seq === undefined ? null : { epoch, seq: Number(seq) }
}

// What a batch becomes once the authority has accepted + ordered it. The ops
// here are the *resolved* rows (post-commit: db defaults, generated columns),
// which is what every consumer applies.
export type SequencedBatch<T extends object = Record<string, unknown>> = WriteBatch<T> & {
  seq: Cursor
  // sentinel: this channel's backlog has been fully replayed to you.
  ready?: boolean
  // this batch replaces the channel rather than appending to it: the consumer
  // clears its state before applying (see docs/architecture.md §8).
  reset?: boolean
  // this batch answers a subscribe for this slice. With `reset`, it replaces only
  // the rows of that slice, never the whole channel (docs/architecture.md §18).
  slice?: SliceValue
  // this batch answers the subscribe that carried the same `ref`. The fan-out carries
  // none, so a client can tell the two apart while it waits.
  ref?: number
  // which life of the room's log `seq` counts in. On every frame, not only the first one
  // of a socket: a hibernated room can wake over a new log with its sockets still open.
  epoch?: string
}

// Reply to POST /write in controlled mode (the accept-and-ack).
// The ack's job is to hand back the match token so the caller's handler can
// await seq appearing on the down-stream (awaitTxId-style) and then resolve.
// The resolved data itself arrives via the stream like everyone else's, so
// `changed` is an OPTIONAL latency optimization (e.g. for a caller that holds
// no stream subscription).
export type WriteAck = {
  // the seq assigned to each accepted batch, in submit order
  accepted: { channel: string; seq: Cursor }[]
  // optional: resolved rows, when the caller wants them without waiting for the
  // stream. Empty when client-minted ids win and there are no generated cols.
  changed?: SequencedBatch[]
  // which life of the room's log those seqs count in (`SequencedBatch.epoch`)
  epoch?: string
}

// Reply when the POST is rejected, so the mutating client gets the database's
// verdict — not a bare 500. `error` is always set; `channel`/`constraint`/`code`
// are best-effort context pulled from the failure. The client surfaces this and
// rolls its optimistic mutation back.
//
// `code` tells apart two verdicts that share a status: a 409 from a constraint, and
// a 409 from an update that matched no row (§16).
export type WriteReject = {
  error: string
  channel?: string
  constraint?: string
  code?: WriteRejectCode
}

export type WriteRejectCode = 'missing-row'

// The traffic marker: `partyTransport` puts `?proto=party-db` on every connect
// and every write POST. A host that serves other traffic on the same room routes
// party-db requests by it (`isPartyDbRequest`, docs/architecture.md §15); a
// `PartyDbServer` room ignores it. Fixed values — one room never speaks two
// party-db protocols, so there is nothing to configure.
export const PROTO_PARAM = 'proto'
export const PROTO_VALUE = 'party-db'

// The connect parameter that carries a client's first subscribe frames, as a JSON
// array, one per unsliced channel it wants. A connect without it gets every unsliced
// channel, from `?since` (docs/architecture.md §8).
export const SUBSCRIBE_PARAM = 'subscribe'

// The close code a room sends when a socket's identity has changed (a role
// granted or revoked, a user deactivated). The client drops every row that identity
// decided, and its cursors with them, so it reloads those channels from a snapshot: a
// delta would never take back rows the old identity could read and the new one cannot.
export const CLOSE_IDENTITY_CHANGED = 4001

// Checks that a frame is our shape, because composed hosts may not filter
// dispatches cleanly.
export function isSequencedBatch(value: unknown): value is SequencedBatch {
  if (typeof value !== 'object' || value === null) return false
  const frame = value as Partial<SequencedBatch>
  return typeof frame.channel === 'string' && Array.isArray(frame.ops)
}

// One op's shape, checked at the edge before anything reads into it. The access
// gate and the statement builders both index `op.value` by column name, so a null
// or primitive value would throw out of them as a 500 rather than come back as the
// bad request it is. Lives here with the other wire guards, and is the ONE place
// that says what a writable op looks like — nothing downstream re-checks it.
export function isWritableOp(value: unknown): value is WriteEvent {
  if (typeof value !== 'object' || value === null) return false
  const { type, value: row } = value as { type?: unknown; value?: unknown }
  if (type !== 'insert' && type !== 'update' && type !== 'delete') return false
  return typeof row === 'object' && row !== null && !Array.isArray(row)
}

// A string-or-number column's value as both sides compare it: text. A database's
// own ids are as often integers as strings, so `user_id` 1 owns what the `sub`
// claim "1" owns, and thread 7 is the slice a URL's "7" asks for. Anything that
// cannot be an id is nobody, never the string "null" or "[object Object]".
export function idOf(value: unknown): string | null {
  if (typeof value === 'string') return value === '' ? null : value
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : null
  if (typeof value === 'bigint') return String(value)
  return null
}

// A slice value: what a row's `sliceBy` column holds, compared through `idOf`.
export type SliceValue = string | number

export function isSliceValue(value: unknown): value is SliceValue {
  return typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))
}

// The key a subscription is held under: the whole channel, or one slice of it.
// The prefix keeps a slice whose value is "*" apart from the whole channel.
export function subscriptionKey(slice: SliceValue | null): string {
  return slice === null ? '*' : `=${idOf(slice) ?? ''}`
}

// The frames a client sends UP the socket. A subscribe asks the room for one channel,
// or one slice of it; the reply is ordinary batches for that channel, each carrying the
// frame's `ref`, ending in one marked `ready`.
//
// - No `slice`: the whole channel.
// - `since`: the client already holds this as of that seq, so the reply is the delta
//   after it. With none, or one the room no longer retains, the reply is a snapshot.
export type SubscribeFrame = {
  subscribe: string
  slice?: SliceValue
  since?: Cursor
  // the client's name for this request, echoed on every batch that answers it
  ref?: number
}

// Stop sending this slice (or, with no `slice`, the whole-channel subscription)
// to this socket. A slice the socket never subscribed is dropped.
export type UnsubscribeFrame = {
  unsubscribe: string
  slice?: SliceValue
}

export type UpFrame = SubscribeFrame | UnsubscribeFrame

// Same posture as `isSequencedBatch`: a host may share the socket, so prove the
// frame is ours before acting on it.
export function isUpFrame(value: unknown): value is UpFrame {
  if (typeof value !== 'object' || value === null) return false
  const frame = value as Record<string, unknown>
  if (frame.slice !== undefined && !isSliceValue(frame.slice)) return false
  if (frame.ref !== undefined && typeof frame.ref !== 'number') return false
  if (typeof frame.subscribe === 'string') {
    return frame.since === undefined || typeof frame.since === 'number' || typeof frame.since === 'string'
  }
  return typeof frame.unsubscribe === 'string'
}

// Decode one socket frame of ours, or null when it isn't one. Both directions
// need this and for the same reason: a composed host shares the room's socket
// (docs/architecture.md §15), so the stream carries frames party-db did not send
// — binary, text that isn't JSON, JSON of another protocol. Pass the guard for
// the direction you're reading: `isSequencedBatch` coming down, `isUpFrame`
// going up.
export function parseFrame<T>(data: unknown, guard: (value: unknown) => value is T): T | null {
  if (typeof data !== 'string') return null
  try {
    const frame: unknown = JSON.parse(data)
    return guard(frame) ? frame : null
  } catch {
    return null
  }
}
