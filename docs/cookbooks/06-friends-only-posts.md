# Friends-only posts (per-viewer read rules) ✅

A microblog where each post is either **public** or **friends-only**. You can read a
friends-only post if you wrote it, or if you are friends with its author. The friends
graph is populated some other way (a sync job, a webhook, another service). This recipe
only reads it.

[Recipe 5](./05-public-and-private-collections.md) gave every collection a `read` policy,
but the policies were strings: `'public'`, `'authed'`, `'owner'`. This recipe covers the
case a string can't state: whether a viewer may see a row depends on data that is neither
in the row nor equal to the viewer's id. Here that data is the friend graph. So `read`
takes one more form: a function that returns an **expression**, built from the query
combinators your live queries already use. An expression, unlike a plain boolean, can be
lowered both to a SQL `WHERE` for bulk reads and to an in-memory predicate for fan-out.
Everything else from recipe 5 stays the same.

## The rule lives on the collection

```ts
// collections.ts
import { z } from 'zod'
import { definePartyCollection } from 'party-db'
import { eq, or, inArray } from '@tanstack/db'

const postSchema = z.object({
  id: z.string(),
  author_id: z.string(),
  body: z.string(),
  visibility: z.enum(['public', 'friends']),
  created_at: z.number().int(),
})
export type Post = z.infer<typeof postSchema>

// What the read rule receives as `viewer`. server.ts builds it in `loadViewer`.
export type Viewer = { uid: string | null; friends: string[] }

export const collections = [
  definePartyCollection({
    name: 'posts',
    key: 'id',
    schema: postSchema, // required: the rule's columns are checked against it
    ownerColumn: 'author_id',
    access: {
      // public posts to everyone; friends-only posts to the author and their friends
      read: (post, viewer: Viewer) =>
        or(
          eq(post.visibility, 'public'),
          eq(post.author_id, viewer.uid),
          inArray(post.author_id, viewer.friends),
        ),
      insert: 'owner',
      update: 'owner',
      delete: 'owner',
    },
  }),
]
```

The rule reads like the sentence you would say out loud, and no server permissions
layer holds a second copy of it.

## How this extends recipe 5

- **`read` may be a function** `(row, viewer) => Expression`, built from the same
  `eq` / `and` / `or` / `not` / `inArray` / `isNull` / `gt` / `gte` / `lt` / `lte`
  combinators live queries use. `row` holds one ref per column, as a live query's
  `post.author_id` does. The string forms still work for every verb.
- **Only `read` takes a function.** `insert`, `update` and `delete` keep the policy
  strings and role grants from recipe 5. A verb you leave out is denied.
- **The viewer** is the new seam: a value the server builds per user, which the rule
  reads. `ownerColumn` compares a row with the viewer's id. The viewer lets the rule
  read anything you can load about a user, not only their id.

## The server builds the viewer, and party-db caches it

The rule reads `viewer.friends`, so something has to load it. That is the only new
server code: `loadViewer`, which turns a user into a `Viewer`. party-db calls it once
per user and keeps the result in memory, so the fan-out never reloads the graph per
message.

```ts
// server.ts
import { PartyDbServer, getTokenFromRequest, type WriteIdentity } from 'party-db/server'
import { verifyJwt } from './jwt.ts'
import { collections, type Viewer } from './collections.ts'

export class Main extends PartyDbServer {
  collections = collections

  // who is this request? (recipe 5, unchanged)
  auth = (req: Request): WriteIdentity | null => {
    const payload = verifyJwt(getTokenFromRequest(req))
    return payload?.sub ? { claims: { sub: payload.sub } } : null
  }

  // what may they see? The one place the friends list is read.
  loadViewer = ({ uid }: { uid: string | null }): Viewer => ({
    uid,
    friends: uid ? this.friendsOf(uid) : [],
  })

  // the friend graph, populated some other way. A local table here; a fetch() to
  // your social service works too, since loadViewer may return a promise.
  private friendsOf(uid: string): string[] {
    return this.ctx.storage.sql
      .exec('SELECT friend_id FROM friendships WHERE user_id = ?', uid)
      .toArray()
      .map((r) => r.friend_id as string)
  }
}
```

The two hooks answer different questions. `auth` answers "who are you", on every
request. `loadViewer` answers "what may you see", once per user. It receives
`{ uid, roles }`, where `uid` is the `sub` claim `auth` resolved. `roles` holds only
the roles some read grant in the room names, because those are the roles a socket
keeps. If the rule needs another role, load it in `loadViewer` from the uid. Without
a `loadViewer`, the rule receives `{ uid, roles }` itself.

If `loadViewer` throws, that user reads nothing from any collection with an expression
rule. party-db does not keep the failure, so the next read of that user calls
`loadViewer` again. A read rule fails closed.

## Keeping the cache fresh

The cache lives in memory and keeps the 1,000 most recently used viewers. A room that
hibernates or restarts loads each viewer again the first time it needs one. The friends list changes elsewhere, so the code that
changes it tells the room:

```ts
// in the room, after the friendships table changes for `uid`
await this.refreshViewer(uid)
```

`refreshViewer(uid)` loads that user's viewer again. It then sends each of their live
sockets a fresh snapshot of every collection with an expression rule. The client needs
no code for this and does not reconnect.

## The client doesn't change at all

The client has no read-auth code, because the server does the filtering. Compose your
feed from `db.posts` like any collection, and you get the posts you are allowed to see:

```tsx
const { data: feed } = useLiveQuery((q) =>
  q.from({ post: db.posts }).orderBy(({ post }) => post.created_at, 'desc'),
)

// publish: author_id is stamped from your uid (recipe 5), so you choose only the reach
const post = (body: string, visibility: 'public' | 'friends') =>
  db.posts.insert({ id: crypto.randomUUID(), body, visibility, created_at: Date.now() })
```

Your friend's socket receives your friends-only post when it commits. A stranger's
socket never receives it.

An update can move a post into or out of someone's reach. If you change a post from
public to friends-only, a stranger's client receives a delete for it. If you change it
back, they receive an insert.

## One rule, two lowerings

You write the rule once. party-db compiles it once per viewer, with that viewer's `uid`
and `friends` filled in, and lowers it two ways:

- **The snapshot** reads through a SQL `WHERE`:
  `visibility = ? OR author_id = ? OR author_id IN (SELECT value FROM json_each(?))`.
  The friends list is one bound JSON value, so a long list does not run into a bind
  limit.
- **The fan-out and the `?since` delta** run the same rule as an in-memory predicate
  over each row. A friends-only post written by any path, including the room's own
  `commit()`, reaches only the sockets whose viewer the rule admits.

Both lowerings give the same verdict for every row. `test/read-rules.oracle.test.ts`
checks that against an independent model of the rules below.

### What a rule can say

A rule compares columns with values, or columns with columns of the same type. It
combines comparisons with `and`, `or` and `not`. The server compiles the rule when a
viewer first needs it, and refuses some rules there with a `ReadRuleError`, because
SQLite and JavaScript would answer them differently:

- `gt` / `gte` / `lt` / `lte` on a column that is not a number, or against text
- a boolean compared with a column that is not boolean, or the reverse
- two columns of different types
- a column the schema does not declare, or a JSON column in a comparison
- anything but a boolean where a condition is expected, such as a number column on
  its own or a `1` inside `and`
- any function other than the ten listed above, such as `like` or `upper`

A refused rule reads as empty, and the error is logged.

A few comparisons behave the way SQL does, not the way `===` does:

- A value takes the type of the column it meets. The uid `"1"` matches an integer
  `author_id` of `1`.
- A comparison with `null` is unknown, and an unknown row is not shown.
- An empty `inArray` list matches no row. A `null` in the list makes a miss unknown,
  as in SQL, so `not(inArray(post.author_id, list))` hides every row when `list`
  holds a `null`.
- A comparison that names no column, such as `eq(viewer.uid, 'admin')`, is evaluated
  once when the rule compiles.

## Trade-offs

1. **The rule has to stay expressible.** It is bounded by what the combinators can say
   over the row's own columns and the viewer's values. That fits the friends rule, but
   not arbitrary JS, joins, or aggregates.
2. **The cache is eventually consistent.** A viewer is stale until `refreshViewer` runs.
   That is fine for "see a friend's posts". It is not fine where a removed friend must
   lose access at once; gate those reads on a live check instead.
3. **A reconnect reloads the collection.** Every connect sends a full snapshot of each
   collection with an expression rule, filtered by the `WHERE`, instead of a `?since`
   delta. A delta judged by today's viewer cannot take back a row that yesterday's viewer
   could read.
4. **`loadViewer` runs inside the room's write queue.** A slow loader delays writes while
   it runs. It runs once per user, and again after `refreshViewer`, a failed load, or a
   restart. A loader must not call the room's `commit()`, which waits on the same queue.
5. **Not supported yet:** an expression rule on a `sliceBy` or `snapshot: false`
   collection (the server refuses both at start), a client-side predictor, and a SQL
   lowering for Postgres. On
   Postgres the rule filters in memory after the read, so the result is the same and the
   read is wider.
