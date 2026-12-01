import PartySocket from 'partysocket'
import { createPartyDb, partyTransport } from '../../../src/client/index.ts'
import { notes, todos } from '../collections.ts'
import { ROOM_TTL_MS, isTraceFrame, type TraceEvent } from '../trace.ts'
import { USER, type ClientId } from './animator.ts'

export type Mode = 'blob' | 'sqlite'
export const PARTY: Record<Mode, string> = { blob: 'blob-room', sqlite: 'sqlite-room' }

// Each visitor gets a room of their own, kept for the tab's session. A saved id
// is dropped at half the room's lifetime, so a tab never reopens a room that is
// about to delete itself.
const ROOM_KEY = 'party-db-site:room'
const ROOM_MAX_AGE_MS = ROOM_TTL_MS / 2

function roomId(): string {
  try {
    const saved = JSON.parse(sessionStorage.getItem(ROOM_KEY) ?? 'null') as { id: string; at: number } | null
    if (saved && Date.now() - saved.at < ROOM_MAX_AGE_MS) return saved.id
  } catch {}
  const id = `demo-${crypto.randomUUID().slice(0, 13)}`
  try {
    sessionStorage.setItem(ROOM_KEY, JSON.stringify({ id, at: Date.now() }))
  } catch {}
  return id
}

function connect(mode: Mode, room: string, client: ClientId) {
  const transport = partyTransport({ host: location.host, party: PARTY[mode], room, token: USER[client] })
  return createPartyDb(transport, [todos, notes])
}

export type Session = ReturnType<typeof open>

function open(mode: Mode) {
  const room = roomId()
  const listeners = new Set<(event: TraceEvent) => void>()
  // A plain socket on the same room, outside party-db, for the room's trace.
  const observer = new PartySocket({ host: location.host, party: PARTY[mode], room, query: { observer: '1' } })
  observer.addEventListener('message', (e: MessageEvent) => {
    if (typeof e.data !== 'string') return
    let frame: unknown
    try {
      frame = JSON.parse(e.data)
    } catch {
      return
    }
    if (isTraceFrame(frame)) for (const l of listeners) l(frame.trace)
  })
  const A = connect(mode, room, 'A')
  const B = connect(mode, room, 'B')
  return {
    mode,
    room,
    clients: { A, B },
    onTrace(listener: (event: TraceEvent) => void) {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
    close() {
      observer.close()
      A.close()
      B.close()
    },
  }
}

let current: Session | null = null

export function sessionFor(mode: Mode): Session {
  if (current?.mode === mode) return current
  current?.close()
  current = open(mode)
  return current
}
