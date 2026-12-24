import { test, expect } from '@playwright/test'
import http from 'node:http'
import net from 'node:net'
import type { AddressInfo } from 'node:net'

// The app behind a slow uplink: a POST reaches the server only if the browser still
// holds the request open after a delay.
function slowUplink(target: URL) {
  const proxy = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    if (req.method === 'POST') await new Promise((resolve) => setTimeout(resolve, 1_000))
    if (res.destroyed) return // the browser cancelled it
    const forward = http.request(new URL(req.url!, target), { method: req.method, headers: req.headers }, (from) => {
      res.writeHead(from.statusCode!, from.headers)
      from.pipe(res)
    })
    forward.end(Buffer.concat(chunks))
  })
  proxy.on('upgrade', (req, socket, head) => {
    const upstream = net.connect(Number(target.port), target.hostname, () => {
      const headers = Object.entries(req.headers).map(([name, value]) => `${name}: ${value}\r\n`)
      upstream.write(`GET ${req.url} HTTP/1.1\r\n${headers.join('')}\r\n`)
      upstream.write(head)
      upstream.pipe(socket).pipe(upstream)
    })
    upstream.on('error', () => socket.destroy())
    socket.on('error', () => upstream.destroy())
  })
  return proxy
}

test('a write still on its way when the page navigates away reaches the server', async ({ context, baseURL }) => {
  const proxy = slowUplink(new URL(baseURL!))
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
  try {
    const page = await context.newPage()
    await page.goto(`http://127.0.0.1:${(proxy.address() as AddressInfo).port}/`)
    const text = `leaving ${Date.now()}`
    await page.getByPlaceholder('new todo').fill(text)
    const sent = page.waitForRequest((req) => req.method() === 'POST')
    await page.getByRole('button', { name: 'add' }).click()
    await sent
    await page.goto('about:blank')

    const other = await context.newPage()
    await other.goto('/')
    await expect(other.getByText(text)).toBeVisible()
  } finally {
    proxy.closeAllConnections()
    proxy.close()
  }
})
