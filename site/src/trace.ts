// What the demo room reports to the page's observer socket while it handles a
// write. Site-only: party-db itself has no trace stream. The room produces these
// from its own seams (onRequest, the adapter, the SQL engine), so every SQL line
// on the page is a statement the room actually ran.

export type TraceBatch = {
  channel: string
  seq: number | string
  rows: Record<string, unknown>[]
  // 'everyone' for a public read; otherwise the uids whose sockets get the batch
  readers: 'everyone' | string[]
}

export type TraceEvent =
  // the first op's channel and verb: the demo sends one op per write
  | { kind: 'arrive'; key: string; from: string | null; channel: string; verb: string }
  | { kind: 'sql'; key: string; phase: 'read' | 'write'; sql: string; binds: unknown[] }
  | { kind: 'begin'; key: string }
  | { kind: 'commit'; key: string; batches: TraceBatch[] }
  | { kind: 'rollback'; key: string; error: string }
  | { kind: 'response'; key: string; status: number; body: unknown }

export type TraceFrame = { trace: TraceEvent }

export function isTraceFrame(value: unknown): value is TraceFrame {
  return typeof value === 'object' && value !== null && 'trace' in value
}

// How long the room holds each write at each step, so a person can follow it.
// The page's animation spends the same time on the matching wires.
export const PACE_MS = 420

// A room deletes itself this long after it first starts.
export const ROOM_TTL_MS = 24 * 60 * 60 * 1000
