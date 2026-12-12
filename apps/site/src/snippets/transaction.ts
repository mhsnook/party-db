import { createTransaction } from '@tanstack/db'
import { db, persist } from './client.ts'

declare const me: string
// ---
const tx = createTransaction({ mutationFn: persist })
tx.mutate(() => {
  db.todos.insert({ id: 'cake', title: 'Pick up the cake', done: false, owner_id: me })
  db.notes.insert({ id: 'fridge', title: 'Cake is in the back fridge', done: false, owner_id: me })
})
await tx.isPersisted.promise // both rows commit, or neither does
