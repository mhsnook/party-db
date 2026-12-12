import { SimRoom, type Channel, type Mode, type Op, type Row, type WriteResult } from './room.ts'

export type ClientId = 'A' | 'B'
export const USER: Record<ClientId, string> = { A: 'ana', B: 'bo' }
export const NAME: Record<ClientId, string> = { A: 'Ana', B: 'Bo' }

export type Item = Row & { channel: Channel; pending: boolean }
type Entry = { channel: Channel; row: Row }
type View = { synced: Map<string, Entry>; optimistic: Map<string, Entry>; error: string | null }

// Two clients on one simulated room. Each client shows the rows the room sent
// it, overlaid with its own writes that haven't settled: the optimistic state
// TanStack DB keeps in a real app.
export class DemoSession {
  readonly room: SimRoom
  private views: Record<ClientId, View>
  private listeners = new Set<() => void>()
  private version = 0
  private errorTimers: Partial<Record<ClientId, ReturnType<typeof setTimeout>>> = {}

  constructor(readonly mode: Mode) {
    this.room = new SimRoom(mode, (uid, channel, row) => {
      for (const c of ['A', 'B'] as const) if (uid === 'everyone' || USER[c] === uid) this.views[c].synced.set(row.id, { channel, row })
      this.changed()
    })
    const view = (c: ClientId): View => ({
      synced: new Map(this.room.snapshot(USER[c]).map((e) => [e.row.id, e])),
      optimistic: new Map(),
      error: null,
    })
    this.views = { A: view('A'), B: view('B') }
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => void this.listeners.delete(listener)
  }
  getVersion = () => this.version

  private changed() {
    this.version += 1
    for (const l of this.listeners) l()
  }

  items(c: ClientId): Item[] {
    const { synced, optimistic } = this.views[c]
    const merged = new Map(synced)
    for (const [id, e] of optimistic) merged.set(id, e)
    return [...merged.values()].map(({ channel, row }) => ({ ...row, channel, pending: optimistic.has(row.id) }))
  }

  error(c: ClientId): string | null {
    return this.views[c].error
  }

  find(c: ClientId, pick: (item: Item) => boolean): Item | undefined {
    return this.items(c).find(pick)
  }

  async write(c: ClientId, op: Op): Promise<WriteResult> {
    const view = this.views[c]
    view.optimistic.set(op.row.id, { channel: op.channel, row: op.row })
    this.changed()
    const res = await this.room.write(USER[c], op)
    view.optimistic.delete(op.row.id)
    if (!res.ok) {
      view.error = `${res.status} · ${res.constraint ?? res.error}`
      clearTimeout(this.errorTimers[c])
      this.errorTimers[c] = setTimeout(() => {
        view.error = null
        this.changed()
      }, 5000)
    }
    this.changed()
    return res
  }
}
