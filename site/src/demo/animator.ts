import { accessFor } from '../../../src/schema.ts'
import { notes, todos } from '../collections.ts'
import { PACE_MS, type TraceEvent } from '../trace.ts'

export type ClientId = 'A' | 'B'
export const USER: Record<ClientId, string> = { A: 'ana', B: 'bo' }
export const NAME: Record<ClientId, string> = { A: 'Ana', B: 'Bo' }
const CLIENT_OF: Record<string, ClientId> = { ana: 'A', bo: 'B' }

const COLOR = { write: '#a48bff', commit: '#35d0b8', fan: '#f6b94a', reject: '#ff6f8a', idle: '#4f606c' }
type LogKind = 'w' | 'd' | 'o' | 'x' | 'n'

const svgNS = 'http://www.w3.org/2000/svg'
const reduceMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches
const sleep = (ms: number) => new Promise((r) => setTimeout(r, reduceMotion() ? 0 : ms))

type Flight = { key: string; client: ClientId; rolledBack: boolean }

export function short(value: unknown): string {
  if (typeof value === 'string') {
    const s = value.length > 22 ? value.slice(0, 20) + '…' : value
    return `'${s}'`
  }
  return JSON.stringify(value)
}
function row(value: Record<string, unknown>): string {
  return '{ ' + Object.entries(value).map(([k, v]) => `${k}: ${short(v)}`).join(', ') + ' }'
}

// Draws the room's trace onto the pipeline SVG and the log. Every step of every
// write joins one chain: the room commits one write at a time, and two writes
// animating at once would interleave their log lines.
export class Animator {
  private flights = new Map<string, Flight[]>()
  private chain: Promise<void> = Promise.resolve()

  constructor(
    private svg: SVGSVGElement,
    private logEl: HTMLElement,
  ) {}

  private el<T extends Element>(id: string): T {
    const found = this.svg.querySelector<T>(`[data-id="${id}"]`)
    if (!found) throw new Error(`pipeline has no element ${id}`)
    return found
  }

  log(kind: LogKind, who: string, text: string) {
    const line = document.createElement('div')
    line.className = kind
    const b = document.createElement('b')
    b.textContent = who
    const tx = document.createElement('span')
    tx.className = 'tx'
    tx.textContent = text
    line.append(b, tx)
    this.logEl.append(line)
    while (this.logEl.children.length > 120) this.logEl.firstElementChild?.remove()
    this.logEl.scrollTop = this.logEl.scrollHeight
  }

  private separator() {
    if (!this.logEl.lastElementChild || this.logEl.lastElementChild.classList.contains('sep')) return
    const s = document.createElement('span')
    s.className = 'sep'
    this.logEl.append(s)
  }

  light(id: string, color: string, ms = 900) {
    const g = this.el<SVGGElement>(id)
    g.style.setProperty('--hl', color)
    g.classList.add('on')
    setTimeout(() => g.classList.remove('on'), reduceMotion() ? 300 : ms)
  }

  travel(pathId: string, color: string, { reverse = false, fade = 1 } = {}): Promise<void> {
    const path = this.el<SVGPathElement>(pathId)
    const length = path.getTotalLength()
    const dot = document.createElementNS(svgNS, 'g')
    const halo = document.createElementNS(svgNS, 'circle')
    halo.setAttribute('r', '9')
    halo.setAttribute('fill', color)
    halo.setAttribute('opacity', '.55')
    halo.setAttribute('filter', 'url(#glow)')
    const core = document.createElementNS(svgNS, 'circle')
    core.setAttribute('r', '3.6')
    core.setAttribute('fill', color)
    dot.append(halo, core)
    this.el<SVGGElement>('dots').append(dot)
    path.style.setProperty('--hl', color)
    path.classList.add('hot')
    const duration = reduceMotion() ? 1 : PACE_MS
    return new Promise((done) => {
      const t0 = performance.now()
      const step = (now: number) => {
        const k = Math.min(1, (now - t0) / duration)
        const eased = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2
        const p = Math.min(eased, fade)
        const pt = path.getPointAtLength((reverse ? 1 - p : p) * length)
        dot.setAttribute('transform', `translate(${pt.x},${pt.y})`)
        if (fade < 1) dot.setAttribute('opacity', String(Math.max(0, 1 - k * 1.1)))
        if (k < 1) requestAnimationFrame(step)
        else {
          dot.remove()
          setTimeout(() => path.classList.remove('hot'), 250)
          done()
        }
      }
      requestAnimationFrame(step)
    })
  }

  private then(step: () => void | Promise<void>) {
    this.chain = this.chain.then(step).catch((e: unknown) => console.error(e))
  }

  // The page calls this the moment a client's collection hands a write to party-db.
  send(client: ClientId, key: string, describe: string) {
    const flight: Flight = { key, client, rolledBack: false }
    const queue = this.flights.get(key) ?? []
    queue.push(flight)
    this.flights.set(key, queue)
    this.then(() => {
      this.separator()
      this.log('w', `client ${client}`, `${describe} → optimistic now, POST /write`)
      return this.travel(`in${client}`, COLOR.write)
    })
  }

  private current(key: string): Flight | undefined {
    return this.flights.get(key)?.[0]
  }

  private finish(flight: Flight) {
    const queue = this.flights.get(flight.key)
    const at = queue?.indexOf(flight) ?? -1
    if (!queue || at === -1) return
    queue.splice(at, 1)
    if (!queue.length) this.flights.delete(flight.key)
  }

  // The page calls this when the write's transaction settles. A write the room
  // never traced (no observer connected yet) would otherwise stay queued, and
  // the next write on that row would be drawn as this one. The delay lets a
  // trace that arrives after the settle still find its flight.
  settled(client: ClientId, key: string) {
    const flight = this.flights.get(key)?.find((f) => f.client === client)
    if (flight) setTimeout(() => this.finish(flight), PACE_MS * 5)
  }

  onTrace(event: TraceEvent) {
    // A row can have writes from both clients in flight. `arrive` names the
    // writer, so it moves that client's flight to the front for the events after it.
    if (event.kind === 'arrive') {
      const queue = this.flights.get(event.key)
      const mine = queue?.findIndex((f) => USER[f.client] === event.from) ?? -1
      if (queue && mine > 0) queue.unshift(...queue.splice(mine, 1))
    }
    const flight = this.current(event.key)
    if (!flight) return
    switch (event.kind) {
      case 'arrive':
        this.then(async () => {
          this.light('lobby', COLOR.write)
          this.log('w', 'lobby', `authorize(req) in the Worker → let through`)
          this.log('w', 'auth', `token → sub: ${short(event.from)}`)
          await this.travel('s1', COLOR.write)
          this.light('gate', COLOR.write, 1200)
          this.log('w', 'gate', `${event.channel}.${event.verb}: ${policyOf(event.channel, event.verb)}`)
        })
        break
      case 'sql':
        this.then(() => {
          if (event.phase === 'read') this.log('w', 'gate', `read the row as it stands: ${event.sql}  ← ${event.binds.map(short).join(', ')}`)
          else this.log('d', 'sql', `${event.sql}${event.binds.length ? `  ← ${event.binds.map(short).join(', ')}` : ''}`)
        })
        break
      case 'begin':
        this.then(async () => {
          this.log('w', 'gate', 'allowed ✓')
          await this.travel('s2', COLOR.write)
          this.light('commit', COLOR.commit, 1400)
          this.log('d', 'commit', 'one transaction for the whole POST')
          await this.travel('toDb', COLOR.commit)
          this.el('db').classList.add('on')
        })
        break
      case 'rollback':
        flight.rolledBack = true
        this.then(async () => {
          this.log('x', 'rollback', event.error)
          this.el('db').classList.remove('on')
          await this.travel('toDb', COLOR.reject, { reverse: true })
          await this.travel('s2', COLOR.reject, { reverse: true })
          await this.travel('s1', COLOR.reject, { reverse: true })
          await this.travel(`in${flight.client}`, COLOR.reject, { reverse: true })
        })
        break
      case 'commit':
        this.then(async () => {
          for (const b of event.batches) for (const r of b.rows) this.log('d', 'returning', row(r))
          this.el('db').classList.remove('on')
          await this.travel('toDb', COLOR.commit, { reverse: true })
          await this.travel('s3', COLOR.commit)
          const last = event.batches[event.batches.length - 1]
          if (last) {
            this.el('seqText').textContent = `_oplog · seq ${last.seq}`
            const chip = this.el('seqChip')
            chip.classList.add('bump')
            setTimeout(() => chip.classList.remove('bump'), 900)
            this.log('d', '_oplog', `seq ${last.seq}`)
          }
          await this.travel('s4', COLOR.fan)
          this.light('fan', COLOR.fan, 1400)
          const reach = new Set<ClientId>()
          for (const b of event.batches) {
            if (b.readers === 'everyone') {
              reach.add('A')
              reach.add('B')
              this.log('o', 'fan-out', `${b.channel} reads are public → one message to every socket`)
            } else {
              for (const uid of b.readers) if (CLIENT_OF[uid]) reach.add(CLIENT_OF[uid])
              this.log('o', 'fan-out', `${b.channel} reads are owner-only → ${b.readers.join(', ')}'s sockets`)
            }
          }
          await Promise.all(
            (['A', 'B'] as const).map((c) =>
              this.travel(`out${c}`, reach.has(c) ? COLOR.fan : COLOR.idle, { fade: reach.has(c) ? 1 : 0.28 }),
            ),
          )
          for (const c of ['A', 'B'] as const) if (!reach.has(c)) this.log('n', 'fan-out', `${NAME[c]} can't read it, so nothing is sent`)
        })
        break
      case 'response':
        this.then(async () => {
          if (event.status >= 200 && event.status < 300) {
            const seqs = (event.body as { accepted?: { seq: unknown }[] } | null)?.accepted?.map((a) => a.seq) ?? []
            this.log('o', `client ${flight.client}`, `ack seq ${seqs.join(', ')} → waitForSeq settles the optimistic row`)
          } else {
            const error = (event.body as { error?: string } | null)?.error ?? 'refused'
            this.log('x', 'response', `${event.status} ${error}`)
            if (!flight.rolledBack) {
              await this.travel('s1', COLOR.reject, { reverse: true })
              await this.travel(`in${flight.client}`, COLOR.reject, { reverse: true })
            }
            this.log('x', `client ${flight.client}`, 'TanStack DB rolls the optimistic change back')
          }
          await sleep(100)
          this.finish(flight)
        })
        break
    }
  }

  note(text: string) {
    this.separator()
    this.log('n', 'room', text)
  }
}

const COLLECTIONS = { todos, notes }
const MEANS: Record<string, string> = {
  public: 'anyone',
  authed: 'any signed-in writer',
  owner: "only the row's owner",
  none: 'nobody',
}

function policyOf(channel: string, verb: string): string {
  const collection = COLLECTIONS[channel as keyof typeof COLLECTIONS]
  if (!collection || !['read', 'insert', 'update', 'delete'].includes(verb)) return 'unknown collection'
  const policy = accessFor(collection, verb as 'insert')
  return typeof policy === 'string' ? `'${policy}' → ${MEANS[policy]}` : JSON.stringify(policy)
}
