import { readFileSync } from 'node:fs'
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { codeToHtml } from 'shiki'

const here = (path: string) => new URL(path, import.meta.url)

// The page's code samples are real files under src/snippets/, typechecked against
// the repo's ../src, so a sample that drifts from the API fails `pnpm typecheck`.
// `<!--snippet:name-->` in index.html becomes that file, highlighted. Lines above
// a `// ---` marker set up the sample and stay off the page, and imports of the
// repo's ../src read as the published package names.
function snippets(): Plugin {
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
      const names = [...html.matchAll(/<!--snippet:([\w.]+)-->/g)].map((m) => m[1]!)
      const rendered = await Promise.all(names.map((name) => render(`src/snippets/${name}`)))
      let out = html.replaceAll('{{version}}', version)
      names.forEach((name, i) => (out = out.replace(`<!--snippet:${name}-->`, () => rendered[i]!)))
      return out
    },
  }
}

export default defineConfig({
  plugins: [react(), snippets()],
  server: { host: '127.0.0.1' },
})
