import { z } from 'zod'
import { definePartyCollection } from '../../src/index.ts'

export const todoSchema = z.object({
  id: z.string(),
  title: z.string(),
  done: z.boolean(),
  owner_id: z.string(),
})

export const noteSchema = z.object({
  id: z.string(),
  title: z.string(),
  done: z.boolean(),
  owner_id: z.string(),
})

export type Todo = z.infer<typeof todoSchema>

export const todos = definePartyCollection({
  name: 'todos',
  key: 'id',
  schema: todoSchema,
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
  schema: noteSchema,
  ownerColumn: 'owner_id',
})
