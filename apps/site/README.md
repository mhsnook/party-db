# party-db homepage

The homepage is a static page (`index.html`) with one interactive part: two
clients, Ana and Bo, writing to a room. Between them, the page draws what the
room does with each write, and a log shows the SQL it would run.

## How to run

From the root of this repo:

```bash
pnpm install    # one install for the whole workspace
cd apps/site
pnpm dev        # vite on :5173
```

Open <http://127.0.0.1:5173>.

## The demo is a simulation

The demo never runs party-db. `src/demo/room.ts` is a small stand-in for a room.
It follows the steps a real room takes and reports each one as a trace event:

1. A write arrives.
2. The write gate checks the access policy.
3. The commit runs its SQL.
4. The room assigns a seq.
5. The fan-out sends the row to its readers.

`src/demo/animator.ts` draws those events. `src/demo/store.ts` holds each client's
rows, with its unsettled writes on top, the way TanStack DB's optimistic state works.

The SQL in the log is illustrative. It is shaped like what party-db runs, but
nothing executes it, and it does not track party-db's real statements.

## Code samples

Every code sample on the page is a file in `src/snippets/`. The site's
`pnpm typecheck` checks them against party-db's built types, so run
`pnpm --filter party-db build` first. The Vite build highlights
them into `index.html` (the `snippets()` plugin in `vite.config.ts`). Lines above a
`// ---` marker set the sample up and stay off the page.

## CI

CI typechecks and builds the site and runs `e2e/` against the demo. A failure means
the site is broken. It says nothing about the library: the demo never runs party-db.

Like every app, the browser tests run against the built page: `pnpm serve` runs
`wrangler dev`, which serves `dist/` on :8787.

## Deploy

See [`docs/deploying.md`](../docs/deploying.md). The site deploys as a Worker with
static assets only.
