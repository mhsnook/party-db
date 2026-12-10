import { defineConfig } from 'vitest/config'
import { cloudflareTest } from '@cloudflare/vitest-pool-workers'

// The integration suite runs inside workerd (miniflare) so the Durable Object,
// its SQLite, partyserver routing, and the WebSocket path are all real. Kept in
// its own config + `pnpm test:integration` so the fast node unit suite
// (vitest.config.ts) stays pure node and doesn't pay the workerd startup cost.
//
// vitest 4 / pool 0.16 wire the pool as a Vite plugin (`cloudflareTest`) rather
// than the old `defineWorkersConfig` + `poolOptions.workers`.
export default defineConfig({
  plugins: [
    cloudflareTest({
      main: './test/integration/worker.ts',
      miniflare: {
        compatibilityDate: '2025-05-01',
        compatibilityFlags: ['nodejs_compat'],
        // bind the room class to SQLite-backed DO storage (what v1 persists into)
        durableObjects: {
          Main: { className: 'Main', useSQLite: true },
          Guarded: { className: 'Guarded', useSQLite: true },
          Faulty: { className: 'Faulty', useSQLite: true },
          // one collection declared `snapshot: false`: no connect-time rows, live tail only.
          Tailed: { className: 'Tailed', useSQLite: true },
          // `comments` sliced by thread: rows load and fan out per thread.
          Threads: { className: 'Threads', useSQLite: true },
          // the server-layer identity gate (auth, fail-closed default), SQLite-backed.
          Authed: { className: 'Authed', useSQLite: true },
          // writes rows from its own host code through `commit()`, not a POST.
          Hosted: { className: 'Hosted', useSQLite: true },
          // cookbook 5's access policies: a public catalog + per-user owned cards.
          Owned: { className: 'Owned', useSQLite: true },
          // cookbook 6: friends-only posts through an expression read rule.
          Friends: { className: 'Friends', useSQLite: true },
          // role grants: editor-only drafts, owner-or-editor reviews and notes.
          Reviewed: { className: 'Reviewed', useSQLite: true },
          // HOLDS a PartyDbCore instead of subclassing PartyDbServer (issue #43).
          Composed: { className: 'Composed', useSQLite: true },
          // persists into D1 (env.DB) rather than its own SQLite; still a real DO.
          D1Room: { className: 'D1Room', useSQLite: true },
          // persists into a real Postgres (env.PG_URL) over cloudflare:sockets.
          PgRoom: { className: 'PgRoom', useSQLite: true },
          // like PgRoom, but enforces per-user writes with Postgres' own RLS.
          PgRlsRoom: { className: 'PgRlsRoom', useSQLite: true },
        },
        // a local D1 database bound as `env.DB` — the target the D1Adapter persists
        // into (data + _oplog both live here). The value is miniflare's database id.
        d1Databases: { DB: 'party-db-d1-test' },
        // The Postgres connection string, forwarded from the CI/local env into the
        // worker so the pg-connect test can reach a real PG over TCP. Unset when no
        // PG is running — that suite skips on the empty string.
        bindings: { PG_URL: process.env.PG_URL ?? '' },
      },
    }),
  ],
  test: {
    include: ['test/integration/**/*.test.ts'],
  },
})
