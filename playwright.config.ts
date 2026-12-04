import { defineConfig } from '@playwright/test'

// Runs one app's own browser tests (`apps/<app>/e2e/`): `APP=example-react pnpm test:e2e`.
//
// The tests run the app the way it deploys, against the code npm users get: the
// library's dist/, the app's Vite build, and `wrangler dev` serving both the page
// and the Worker on :8787. `pnpm dev` is the other mode, with library source.
const app = process.env.APP
if (!app) throw new Error('Set APP to a directory in apps/, e.g. APP=example-react pnpm test:e2e')
const cwd = `apps/${app}`

export default defineConfig({
  testDir: `${cwd}/e2e`,
  // the tabs in one test share a room, and the tests in one file share a worker
  workers: 1,
  timeout: 30_000,
  reporter: process.env.CI ? 'github' : 'list',
  use: { baseURL: 'http://127.0.0.1:8787', trace: 'off' },
  webServer: {
    command: 'pnpm --filter party-db build && pnpm build && pnpm serve',
    cwd,
    url: 'http://127.0.0.1:8787',
    stdout: 'pipe',
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
})
