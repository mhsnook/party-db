# Deploying the example apps and the homepage

Five apps in this repo deploy as Cloudflare Workers: the four examples and the
homepage (`site/`). This page is the one place that says how each one deploys, and
when a push to `main` builds it.

## How a push to `main` becomes a deploy

Two systems react to a push, and neither waits for the other.

1. **GitHub Actions** (`.github/workflows/ci.yml`) runs on every push to any branch.
   It typechecks, builds and tests each app. It never deploys.
2. **Cloudflare Workers Builds** deploys an app only when that app's Worker is
   connected to this repo in the Cloudflare dashboard. A push to `main` builds a
   connected app if the push changes a file under one of its watch paths.

A red CI run does not stop a deploy. Workers Builds starts from the push itself.

The connection, branch and watch paths live in the dashboard (the Worker →
Settings → Build), not in the repo. If you change them there, update the table
below.

## The recipe every app uses

Connect each app as a **Worker** (Workers & Pages → Create → Workers → import
repository), not as a Pages project. Then set:

| Setting | Value |
| --- | --- |
| Repository | `mhsnook/party-db` |
| Production branch | `main` |
| Non-production branch builds | off |
| Root directory | `apps/<app>`, e.g. `apps/example-react-rdbms` |
| Build command | `pnpm install --frozen-lockfile && pnpm --filter party-db build && pnpm build` |
| Deploy command | `pnpm exec wrangler deploy` |
| Build watch paths (include) | `apps/<app>/*`, `packages/party-db/*`, `pnpm-lock.yaml` |

Why each part is there:

- **`pnpm install`:** run anywhere in the repo, it installs the whole workspace,
  including the `party-db` package each app depends on through `workspace:*`.
- **`pnpm --filter party-db build`:** an app imports party-db through its package
  `exports`, which point at `dist/`. The library must build before the app does.
  The homepage doesn't run party-db, but uses the same recipe.
- **`pnpm build` before deploy:** `wrangler deploy` uploads the app's `dist/` as the
  Worker's static assets, so the Vite build must run first.
- **Watch paths:** an app deploys when its own files change or when the library
  (`packages/party-db/`, or the lockfile) changes, since it runs the library.
- **Worker name:** the Worker's name in the dashboard must equal `name` in the app's
  `wrangler.jsonc`. If they differ, the deploy fails.

## Each app

| App | Worker name | Serves its page | Needs before first deploy | Connected to Workers Builds |
| --- | --- | --- | --- | --- |
| `apps/site/` | `party-db-site` | yes, static assets only | nothing | yes |
| `apps/example-react-rdbms/` | `party-db-example-react-rdbms` | yes | nothing (D1 is optional) | yes |
| `apps/example-react-polyglot/` | `party-db-example-react-polyglot` | yes | nothing | yes |
| `apps/example-react/` | `party-db-example-react` | yes | nothing | yes |
| `apps/example/` | `party-db-example` | yes | nothing | yes |

The last column records the dashboard. Every app is connected, so a push to `main`
that touches an app's watch paths deploys that app.

### `apps/site/`

The homepage is static: its demo simulates a room in the browser and never runs
party-db. Its Worker has no `main` script, only `assets`. The watch paths include
`packages/party-db/*` because the page shows the library's version and typechecked
code samples; the page itself doesn't run the library.

### `apps/example-react-rdbms/`

Its data lives in the Durable Object's SQLite by default, and the room creates its
table on start. To use D1 instead, uncomment `d1_databases` in its
`wrangler.jsonc`, run `wrangler d1 create party-db-example-rdbms`, and paste in the
returned id before deploying.

### `apps/example-react-polyglot/`

Same as rdbms, with no D1 option.

### `apps/example-react/` and `apps/example/`

Each Worker serves its Vite build from `dist/` and the room at `/parties/*`. The
client connects to `location.host`, so the deployed page talks to its own Worker.

## Deploying by hand

From the repo root, after `pnpm install`:

```bash
cd apps/<app> && pnpm deploy:cf
```

In an example, `deploy:cf` builds party-db, then the app, then runs `wrangler deploy`. The first
run walks you through `wrangler login`.
