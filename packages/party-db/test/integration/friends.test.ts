import { describe, it, expect } from 'vitest'
import { SELF } from 'cloudflare:test'
import type { SequencedBatch, WriteBatch } from '../../src/protocol.ts'
import { partyUrl, roomHeader } from './helpers.ts'

// Cookbook 6 at the wire, on a real DO: alice's friends-only posts reach her
// friends' sockets and no one else's, a change to the friend graph reaches live
// sockets through `refreshViewer`, and a reconnect after an offline unfriending
// does not keep the post.

const url = (room: string, query: Record<string, string> = {}) => partyUrl('friends', room, query)

async function connect(room: string, token?: string, since?: number) {
  const query: Record<string, string> = { ...(token ? { token } : {}), ...(since !== undefined ? { since: String(since) } : {}) }
  const res = await SELF.fetch(url(room, query), { headers: { Upgrade: 'websocket', ...roomHeader(room) } })
  expect(res.status).toBe(101)
  const ws = res.webSocket!
  ws.accept()
  const frames: SequencedBatch[] = []
  ws.addEventListener('message', (e) => frames.push(JSON.parse(e.data as string)))
  await expect.poll(() => frames.some((f) => f.reset)).toBe(true)
  return { ws, frames }
}

async function publish(room: string, token: string, id: string, visibility: 'public' | 'friends') {
  const body: WriteBatch[] = [{ channel: 'posts', ops: [{ type: 'insert', value: { id, visibility } }] }]
  const res = await SELF.fetch(url(room), {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, ...roomHeader(room) },
    body: JSON.stringify(body),
  })
  expect(res.status).toBe(200)
}

const graph = async (room: string, verb: 'befriend' | 'unfriend', a: string, b: string) =>
  expect((await SELF.fetch(url(room, { [verb]: a, with: b }), { headers: roomHeader(room) })).status).toBe(200)

// the post ids a socket holds, applying frames in order the way a client does
function held(frames: SequencedBatch[]): string[] {
  const rows = new Set<string>()
  for (const f of frames) {
    if (f.reset) rows.clear()
    for (const op of f.ops) {
      const id = (op.value as { id: string }).id
      if (op.type === 'delete') rows.delete(id)
      else rows.add(id)
    }
  }
  return [...rows].sort()
}

describe('friends-only posts at the wire', () => {
  it('snapshots each viewer with the posts its friends rule admits', async () => {
    const room = 'friends-snapshot'
    await graph(room, 'befriend', 'alice', 'bob')
    await publish(room, 'alice', 'p-public', 'public')
    await publish(room, 'alice', 'p-friends', 'friends')
    const [alice, bob, carol, anon] = [await connect(room, 'alice'), await connect(room, 'bob'), await connect(room, 'carol'), await connect(room)]
    expect(held(alice.frames)).toEqual(['p-friends', 'p-public'])
    expect(held(bob.frames)).toEqual(['p-friends', 'p-public'])
    expect(held(carol.frames)).toEqual(['p-public'])
    expect(held(anon.frames)).toEqual(['p-public'])
    for (const s of [alice, bob, carol, anon]) s.ws.close()
  })

  it("fans a friends-only post out to the author's friends only", async () => {
    const room = 'friends-fanout'
    await graph(room, 'befriend', 'alice', 'bob')
    const [bob, carol] = [await connect(room, 'bob'), await connect(room, 'carol')]
    await publish(room, 'alice', 'p1', 'friends')
    // the public post went out after p1, so once carol has it, p1's fan-out is over
    await publish(room, 'alice', 'p2', 'public')
    await expect.poll(() => held(carol.frames)).toEqual(['p2'])
    expect(held(bob.frames)).toEqual(['p1', 'p2'])
    for (const s of [bob, carol]) s.ws.close()
  })

  it('moves a post onto and off a live socket when refreshViewer runs', async () => {
    const room = 'friends-refresh'
    await publish(room, 'alice', 'p1', 'friends')
    const carol = await connect(room, 'carol')
    expect(held(carol.frames)).toEqual([])
    await graph(room, 'befriend', 'alice', 'carol')
    await expect.poll(() => held(carol.frames)).toEqual(['p1'])
    await graph(room, 'unfriend', 'alice', 'carol')
    await expect.poll(() => held(carol.frames)).toEqual([])
    carol.ws.close()
  })

  it('drops the post on a ?since reconnect after an offline unfriending', async () => {
    const room = 'friends-since'
    await graph(room, 'befriend', 'alice', 'bob')
    await publish(room, 'alice', 'p1', 'friends')
    const first = await connect(room, 'bob')
    expect(held(first.frames)).toEqual(['p1'])
    const cursor = Number(first.frames.at(-1)!.seq)
    first.ws.close()
    await graph(room, 'unfriend', 'alice', 'bob')
    const again = await connect(room, 'bob', cursor)
    // the client keeps what it held, then applies the reconnect's frames on top
    expect(held([...first.frames, ...again.frames])).toEqual([])
  })
})
