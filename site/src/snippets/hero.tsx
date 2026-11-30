import { useLiveQuery } from '@tanstack/react-db'
import { createPartyDb, partyTransport } from '../../../src/client/index.ts'
import { notes, todos } from '../collections.ts'

declare const host: string, id: string, me: string
// ---
const transport = partyTransport({ host, room: 'party-42' })
const { db } = createPartyDb(transport, [todos, notes])

// a normal TanStack DB collection
db.todos.insert({ id, title: 'Pick up the cake', done: false, owner_id: me })

// on another screen, another machine
export function Todos() {
  const { data } = useLiveQuery((q) => q.from({ t: db.todos }))
  return data.map((t) => <p key={t.id}>{t.title}</p>)
}
