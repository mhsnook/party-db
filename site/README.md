# party-db homepage

The homepage is a static page (`index.html`) with one live part: two clients, Ana
and Bo, writing to a real room. Between them, the page draws what the room does
with each write, and a log shows the SQL it ran.

## How to run

From the root of this repo:

```bash
pnpm install
cd site
pnpm install
pnpm dev        # wrangler dev (:8787) + vite (:5173), proxied to one origin
```

Open <http://127.0.0.1:5173>.

## What's real

Each visit gets its own room (`demo-…`, kept for the tab's session). A room deletes
itself a day after it starts. Ana and Bo are two `createPartyDb` clients on that
room with two tokens, so each write is a normal TanStack DB `insert` or `update`.
The access policies, the `CHECK` constraint and the fan-out are party-db's own.

The diagram comes from a trace the room sends to a third socket on the page. The
room in `src/server.ts` produces it from three seams:

- `onRequest` reports the write's arrival and the response it sent.
- `createAdapter` wraps the `SqliteAdapter`, so it reports the transaction's start,
  its resolved rows and seq, or its rollback.
- The adapter's SQL engine reports every statement and its bindings.

The room pauses at each step (`PACE_MS` in `src/trace.ts`) so a person can follow
the dots. The page animates each wire in that same time.

The trace is the site's own code. party-db has no trace stream.

## Storage modes

The **DO SQLite** room (`SqliteRoom`) writes to the tables in `src/migrations/`. The
**Blob** room (`BlobRoom`) runs the same collections with no schema, so party-db
stores each row as JSON in a table it owns. Both rooms serve the same client. D1 and
Postgres speak the same wire, but they need a database of your own, so this demo
doesn't host them.

## Code samples

Every code sample on the page is a file under `src/`, typechecked with the rest of
the site. The Vite build highlights it into `index.html` (the `snippets()` plugin in
`vite.config.ts`). Lines above a `// ---` marker set the sample up and stay off the
page.

## Deploy

```bash
pnpm deploy:cf
```

This builds the page and deploys the Worker, its static assets and both room
classes. It needs no bindings beyond the two Durable Objects in `wrangler.jsonc`.
