import { createPartyDb, partyTransport } from '../../../src/client/index.ts'
import { notes, todos } from '../collections.ts'

declare const token: () => string | undefined
// ---
const transport = partyTransport({
  host: 'party.example.com',
  room: 'party-42',
  token,
})

export const { db, persist } = createPartyDb(transport, [todos, notes])
