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
| Root directory | the app's directory, e.g. `example-react-rdbms` |
| Build command | `pnpm install --dir ../.. && pnpm install && pnpm build` |
| Deploy command | `pnpm exec wrangler deploy` |
| Build watch paths (include) | `<app dir>/*`, `src/*`, `package.json`, `pnpm-lock.yaml` |

Why each part is there:

- **Root install (`--dir ../..`):** an example imports party-db from `../../src`,
  and those files resolve their own imports from the root `node_modules`. The
  homepage doesn't need it, but uses the same recipe.
- **`pnpm build` before deploy:** `wrangler deploy` uploads `dist/` as the Worker's
  static assets, so the Vite build must run first.
- **Watch paths:** an example deploys when its own files change or when the library
  (`src/`, the root `package.json` and lockfile) changes, since it runs the library.
- **Worker name:** the Worker's name in the dashboard must equal `name` in the app's
  `wrangler.jsonc`. If they differ, the deploy fails.

## Each app

| App | Worker name | Serves its page | Needs before first deploy | Connected to Workers Builds |
| --- | --- | --- | --- | --- |
| `site/` | `party-db-site` | yes, static assets only | nothing | yes |
| `example-react-rdbms/` | `party-db-example-react-rdbms` | yes | nothing (D1 is optional) | yes |
| `example-react-polyglot/` | `party-db-example-react-polyglot` | yes | nothing | yes |
| `example-react/` | `party-db-example-react` | **no** | see below | yes |
| `example/` | `party-db-example` | **no** | see below | yes |

The last column records the dashboard. Every app is connected, so a push to `main`
that touches an app's watch paths deploys that app.

### `site/`

The homepage is static: its demo simulates a room in the browser and never runs
party-db. Its Worker has no `main` script, only `assets`. The watch paths include
`src/*` because the page shows the library's version and typechecked code samples;
the page itself doesn't run the library.

### `example-react-rdbms/`

Its data lives in the Durable Object's SQLite by default, and the room creates its
table on start. To use D1 instead, uncomment `d1_databases` in its
`wrangler.jsonc`, run `wrangler d1 create party-db-example-rdbms`, and paste in the
returned id before deploying.

### `example-react-polyglot/`

Same as rdbms, with no D1 option.

### `example-react/` and `example/`

Both are connected, but their `wrangler.jsonc` has no `assets` block, so each
deploy puts only the room (`/parties/*`) online. Their Workers Builds still runs
`pnpm build`, and `wrangler deploy` ignores the `dist/` it produces. Their page runs only under `pnpm dev`, where Vite serves it
and proxies `/parties` to the worker. To deploy the page as well, add
`"assets": { "directory": "./dist" }` to `wrangler.jsonc`, as the other examples do.

## Deploying by hand

From any app's directory, after a root install and the app's own install:

```bash
pnpm build && pnpm exec wrangler deploy
```

The first run walks you through `wrangler login`.
