import { readFileSync } from 'node:fs'
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { codeToHtml } from 'shiki'

const here = (path: string) => new URL(path, import.meta.url)

// The page's code samples are real files under src/, typechecked with the rest of
// the site, so a sample that drifts from the API fails `pnpm typecheck`.
// `<!--snippet:name-->` in index.html becomes that file, highlighted. Lines above
// a `// ---` marker set up the sample and stay off the page, and imports of the
// repo's ../src read as the published package names.
function snippets(): Plugin {
  const files: Record<string, string> = {
    'hero.tsx': 'src/snippets/hero.tsx',
    'client.ts': 'src/snippets/client.ts',
    'server.ts': 'src/snippets/server.ts',
    'transaction.ts': 'src/snippets/transaction.ts',
    'collections.ts': 'src/collections.ts',
  }
  const version = JSON.parse(readFileSync(here('../package.json'), 'utf8')).version as string
  const render = async (file: string) => {
    let code = readFileSync(here(file), 'utf8')
    const marker = code.indexOf('// ---\n')
    if (marker !== -1) code = code.slice(marker + '// ---\n'.length)
    code = code
      .replace(/'(?:\.\.\/)+src\/index\.ts'/g, "'party-db'")
      .replace(/'(?:\.\.\/)+src\/(client|server)\/index\.ts'/g, "'party-db/$1'")
      .trimEnd()
    return codeToHtml(code, { lang: file.endsWith('x') ? 'tsx' : 'ts', theme: 'vitesse-dark' })
  }
  return {
    name: 'party-db-site-snippets',
    async transformIndexHtml(html) {
      let out = html.replaceAll('{{version}}', version)
      for (const [name, file] of Object.entries(files)) {
        const tag = `<!--snippet:${name}-->`
        if (out.includes(tag)) out = out.replace(tag, await render(file))
      }
      return out
    },
  }
}

// Site on :5173, Worker on :8787. /parties/* (HTTP and WebSocket) goes to the
// worker, so the browser talks to one origin.
export default defineConfig({
  plugins: [react(), snippets()],
  // The demo imports party-db from ../../src, which resolves @tanstack/db from the
  // repo root. dedupe keeps ONE copy in the bundle, so useLiveQuery recognizes the
  // collections party-db creates.
  resolve: {
    dedupe: ['@tanstack/db'],
  },
  server: {
    host: '127.0.0.1',
    proxy: {
      '/parties': { target: 'http://127.0.0.1:8787', ws: true, changeOrigin: true },
    },
  },
})
