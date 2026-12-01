import { z } from 'zod'
import { definePartyCollection } from '../../../src/index.ts'

// todos and notes share one row shape
const itemSchema = z.object({
  id: z.string(),
  title: z.string(),
  done: z.boolean(),
  owner_id: z.string(),
})

export type Item = z.infer<typeof itemSchema>

export const todos = definePartyCollection({
  name: 'todos',
  key: 'id',
  schema: itemSchema,
  ownerColumn: 'owner_id',
  access: {
    read: 'public',
    insert: 'authed',
    update: 'owner',
    delete: 'owner',
  },
})

// an owner column alone means owner-only, for every verb
export const notes = definePartyCollection({
  name: 'notes',
  key: 'id',
  schema: itemSchema,
  ownerColumn: 'owner_id',
})
