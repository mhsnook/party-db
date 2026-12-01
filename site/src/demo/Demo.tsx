import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { useLiveQuery } from '@tanstack/react-db'
import { WriteError } from '../../../src/client/index.ts'
import type { Item } from '../collections.ts'
import { Animator, NAME, USER, short, type ClientId } from './animator.ts'
import { sessionFor, type Mode, type Session } from './session.ts'

type Channel = 'todos' | 'notes'
type Row = Item & { channel: Channel }

const DB_LABEL: Record<Mode, { name: string; sub: string }> = {
  sqlite: { name: 'SQLite', sub: 'your tables' },
  blob: { name: 'Blob', sub: 'JSON rows' },
}

const LONG_TITLE = 'Hang the lanterns from the ceiling beams, alternating colours, every 40 cm'

export function Demo() {
  const [mode, setMode] = useState<Mode>('sqlite')
  const session = useMemo(() => sessionFor(mode), [mode])
  const svgRef = useRef<SVGSVGElement>(null)
  const logRef = useRef<HTMLDivElement>(null)
  const [animator, setAnimator] = useState<Animator | null>(null)
  const autoplayed = useRef(false)

  useEffect(() => {
    if (svgRef.current && logRef.current) setAnimator(new Animator(svgRef.current, logRef.current))
  }, [])

  useEffect(() => {
    if (!animator) return
    animator.note(`room ${session.room} on ${mode === 'sqlite' ? 'DO SQLite' : 'Blob'}: todos (public reads) and notes (owner only)`)
    return session.onTrace((event) => animator.onTrace(event))
  }, [animator, session, mode])

  // one write on first load, so the page shows the round trip without a click
  useEffect(() => {
    if (!animator || autoplayed.current) return
    autoplayed.current = true
    const t = setTimeout(() => write(animator, session, 'A', 'todos', 'Pick up the cake'), 1400)
    return () => clearTimeout(t)
  }, [animator, session])

  return (
    <>
      <div className="toolbar">
        <div className="toolbar-mode">
          <span className="label">Database</span>
          <div className="seg" role="group" aria-label="Database">
            <button type="button" aria-pressed={mode === 'blob'} onClick={() => setMode('blob')}>
              Blob
            </button>
            <button type="button" aria-pressed={mode === 'sqlite'} onClick={() => setMode('sqlite')}>
              DO SQLite
            </button>
            <button type="button" disabled title="Runs the same wire against your own D1 database. Not hosted in this demo.">
              D1
            </button>
            <button type="button" disabled title="Runs the same wire against your own Postgres. Not hosted in this demo.">
              Postgres
            </button>
          </div>
        </div>
        <div className="tries">
          <button type="button" className="try" onClick={() => animator && tickOthers(animator, session)}>
            Bo ticks Ana's todo
          </button>
          <button
            type="button"
            className="try"
            disabled={mode === 'blob'}
            title={mode === 'blob' ? 'The Blob room has no table, so no CHECK constraint to refuse it.' : undefined}
            onClick={() => animator && write(animator, session, 'A', 'todos', LONG_TITLE)}
          >
            Ana sends a title the table refuses
          </button>
          <button type="button" className="try" onClick={() => animator && write(animator, session, 'A', 'notes', 'Cake is in the back fridge')}>
            Ana writes a private note
          </button>
        </div>
      </div>

      <div className="stage">
        <ClientPane key={`A-${mode}`} client="A" session={session} animator={animator} />
        <div className="pipe">
          <Pipeline svgRef={svgRef} mode={mode} />
        </div>
        <ClientPane key={`B-${mode}`} client="B" session={session} animator={animator} />
        <div className="logbox">
          <div className="log" ref={logRef} aria-live="polite" />
        </div>
      </div>
    </>
  )
}

function write(animator: Animator, session: Session, client: ClientId, channel: Channel, title: string) {
  const id = crypto.randomUUID()
  const value = { id, title, done: false, owner_id: USER[client] }
  animator.send(client, id, `db.${channel}.insert({ title: ${short(title)} })`)
  const tx = session.clients[client].db[channel].insert(value)
  report(animator, client, id, tx.isPersisted.promise)
}

function toggle(animator: Animator, session: Session, client: ClientId, item: Row) {
  animator.send(client, item.id, `db.${item.channel}.update(${short(item.id)}, { done: ${!item.done} })`)
  const tx = session.clients[client].db[item.channel].update(item.id, (draft) => {
    draft.done = !draft.done
  })
  report(animator, client, item.id, tx.isPersisted.promise)
}

function tickOthers(animator: Animator, session: Session) {
  const target = [...session.clients.B.db.todos.values()].find((t) => t.owner_id === 'ana')
  if (target) toggle(animator, session, 'B', { ...target, channel: 'todos' })
}

// The panes show which rows are still waiting on the room, and why a write was
// refused, so the page follows each transaction until it settles.
const pending = new Set<string>()
const listeners = new Set<(client: ClientId, error?: string) => void>()
const notify = (client: ClientId, error?: string) => {
  for (const l of listeners) l(client, error)
}

function report(animator: Animator, client: ClientId, key: string, persisted: Promise<unknown>) {
  pending.add(`${client}:${key}`)
  notify(client)
  persisted.then(
    () => {
      pending.delete(`${client}:${key}`)
      animator.settled(client, key)
      notify(client)
    },
    (e: unknown) => {
      pending.delete(`${client}:${key}`)
      animator.settled(client, key)
      const error =
        e instanceof WriteError ? `${e.status} · ${e.constraint ?? e.message}` : e instanceof Error ? e.message : 'write failed'
      notify(client, error)
    },
  )
}

function ClientPane({ client, session, animator }: { client: ClientId; session: Session; animator: Animator | null }) {
  const { db } = session.clients[client]
  const [title, setTitle] = useState('')
  const [channel, setChannel] = useState<Channel>('todos')
  const [error, setError] = useState<string | null>(null)

  const { data: todoRows } = useLiveQuery((q) => q.from({ t: db.todos }), [db])
  const { data: noteRows } = useLiveQuery((q) => q.from({ n: db.notes }), [db])
  const items: Row[] = [
    ...todoRows.map((t) => ({ ...t, channel: 'todos' as const })),
    ...noteRows.map((n) => ({ ...n, channel: 'notes' as const })),
  ]

  const [, rerender] = useState(0)
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const listener = (c: ClientId, message?: string) => {
      if (c !== client) return
      rerender((n) => n + 1)
      if (!message) return
      setError(message)
      clearTimeout(timer)
      timer = setTimeout(() => setError(null), 5000)
    }
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
      clearTimeout(timer)
    }
  }, [client])

  const submit = (e: FormEvent) => {
    e.preventDefault()
    const value = title.trim()
    if (!value || !animator) return
    write(animator, session, client, channel, value)
    setTitle('')
  }

  const user = USER[client]
  return (
    <div className={`client ${client.toLowerCase()}`} data-testid={`client-${client}`}>
      <header>
        <div className="who">
          <span className="avatar">{client}</span>
          {NAME[client]}
        </div>
        <span className="conn">{user}</span>
      </header>
      <ul className="list">
        {items.map((item) => {
          const waiting = pending.has(`${client}:${item.id}`)
          return (
          <li key={`${item.channel}-${item.id}`} className={`row${item.done ? ' done' : ''}${waiting ? ' pending' : ''}`}>
            <input
              type="checkbox"
              id={`cb-${client}-${item.id}`}
              checked={item.done}
              aria-label={`Done: ${item.title}`}
              onChange={() => animator && toggle(animator, session, client, item)}
            />
            <label className="title" htmlFor={`cb-${client}-${item.id}`}>
              {item.title}
            </label>
            <span className="meta">
              {waiting && <span className="pill pending">pending</span>}
              {item.channel === 'notes' && <span className="pill notes">notes</span>}
              <span className="owner">{item.owner_id}</span>
            </span>
          </li>
          )
        })}
      </ul>
      {error && (
        <p className="error" role="status">
          Rolled back: {error}
        </p>
      )}
      <form className="add" onSubmit={submit}>
        <input
          type="text"
          id={`title-${client}`}
          aria-label={`New item for ${NAME[client]}`}
          placeholder="Add a todo…"
          maxLength={120}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
        />
        <button className="btn" type="submit">
          Add
        </button>
        <div className="opts">
          <label htmlFor={`chan-${client}`}>to</label>
          <select id={`chan-${client}`} value={channel} onChange={(e) => setChannel(e.target.value as Channel)}>
            <option value="todos">todos · everyone reads</option>
            <option value="notes">notes · only {NAME[client]}</option>
          </select>
        </div>
      </form>
    </div>
  )
}

function Pipeline({ svgRef, mode }: { svgRef: React.RefObject<SVGSVGElement | null>; mode: Mode }) {
  const label = DB_LABEL[mode]
  return (
    <svg ref={svgRef} viewBox="0 0 520 560" role="img" aria-label="The room: lobby, write gate, commit to the database, sequence, fan-out to clients">
      <defs>
        <pattern id="dots" width="16" height="16" patternUnits="userSpaceOnUse">
          <circle cx="1" cy="1" r=".8" fill="#1b262e" />
        </pattern>
        <filter id="glow" x="-200%" y="-200%" width="500%" height="500%">
          <feGaussianBlur stdDeviation="4" />
        </filter>
      </defs>
      <rect x="0" y="0" width="520" height="560" fill="url(#dots)" />

      <text className="zlabel" x="260" y="28" textAnchor="middle">
        worker · before the room wakes
      </text>
      <rect className="zone" x="120" y="122" width="280" height="392" rx="16" />
      <text className="zlabel" x="260" y="140" textAnchor="middle">
        durable object · your room
      </text>

      <path className="wire" data-id="inA" d="M0,70 L180,70" />
      <path className="wire" data-id="inB" d="M520,70 L340,70" />
      <path className="wire" data-id="s1" d="M260,90 L260,160" />
      <path className="wire" data-id="s2" d="M260,200 L260,250" />
      <path className="wire" data-id="toDb" d="M340,270 L418,270" />
      <path className="wire" data-id="s3" d="M260,290 L260,355" />
      <path className="wire" data-id="s4" d="M260,381 L260,440" />
      <path className="wire" data-id="outA" d="M180,460 C110,460 70,530 0,530" />
      <path className="wire" data-id="outB" d="M340,460 C410,460 450,530 520,530" />

      <Station id="lobby" y={50} name="Lobby" fn="authorize(req, ctx)" />
      <Station id="gate" y={160} name="Write gate" fn="access policy per verb" />
      <Station id="commit" y={250} name="Commit" fn="one transaction" />
      <g className="seqchip" data-id="seqChip">
        <rect x="205" y="355" width="110" height="26" rx="13" />
        <text x="260" y="372" textAnchor="middle" data-id="seqText">
          _oplog
        </text>
      </g>
      <Station id="fan" y={440} name="Fan-out" fn="only to readers" />

      <g className="db" data-id="db">
        <path className="dbshape" d="M418,248 a42,10 0 0 1 84,0 v44 a42,10 0 0 1 -84,0 z" />
        <path className="dbshape" d="M418,248 a42,10 0 0 0 84,0" fill="none" />
        <text className="dbname" x="460" y="276" textAnchor="middle">
          {label.name}
        </text>
        <text className="dbsub" x="460" y="318" textAnchor="middle">
          {label.sub}
        </text>
      </g>
      <text className="zlabel" x="18" y="58">
        Ana →
      </text>
      <text className="zlabel" x="502" y="58" textAnchor="end">
        ← Bo
      </text>
      <g data-id="dots" />
    </svg>
  )
}

function Station({ id, y, name, fn }: { id: string; y: number; name: string; fn: string }) {
  return (
    <g className="station" data-id={id}>
      <rect x="180" y={y} width="160" height="40" rx="8" />
      <text className="nm" x="194" y={y + 18}>
        {name}
      </text>
      <text className="fn" x="194" y={y + 32}>
        {fn}
      </text>
    </g>
  )
}
