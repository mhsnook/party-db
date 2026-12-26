// The headline client API. Build a transport once, hand it your collection
// configs, get back live TanStack DB collections. That's the whole surface.

import PartySocket from 'partysocket'
import { SyncClient, type ResetReason, type Transport, type SyncClientOptions } from './sync-client.ts'
import { wireCollections, type DbOf, type PartyCollectionConfig } from './collection.ts'
import { guardUnload } from './guard-unload.ts'
import { claimKeepalive } from './keepalive.ts'
import { WriteError, TransportError, AuthError, toWriteReject } from './errors.ts'
import { isSequencedBatch, parseFrame, PROTO_PARAM, PROTO_VALUE, SUBSCRIBE_PARAM } from '../protocol.ts'

// WebSocket close code the server uses when a room-aware auth check rejects the
// connection (docs/auth.md §2). Unlike 1006 (network) / 1011 (server) / normal,
// re-dialing can't fix it — the same token loops — so we treat it as terminal.
const CLOSE_POLICY_VIOLATION = 1008

// The DO / PartyKit transport: down = the partysocket (hibernatable WS on the
// server), up = POST to the same room (so the socket can hibernate).
export function partyTransport(opts: {
  host: string
  room: string
  party?: string
  // optional credential for auth-gated rooms: `Authorization: Bearer <token>` on
  // the POST, `?token=<token>` on the connect (a WS upgrade can't set headers). A
  // function is re-read on every (re)connect / write, so a refreshed token sticks.
  token?: string | (() => string | undefined)
  // send writes with `keepalive`, so one already sent still reaches the server when
  // the page unloads (default true). A write over the browser's keepalive limits is
  // sent without it.
  keepalive?: boolean
}): Transport {
  const party = opts.party ?? 'main'
  const tokenOf = () => (typeof opts.token === 'function' ? opts.token() : opts.token)
  // how far each SyncClient on this transport has got, handed over in `subscribe`
  const resumes = new Set<NonNullable<Parameters<Transport['subscribe']>[1]>>()
  // consumers waiting to hear that the down path was auth-rejected (1008). We
  // fan out to a set so an app can register a handler without racing construction.
  const authListeners = new Set<(error: AuthError) => void>()
  const socket = new PartySocket({
    host: opts.host,
    room: opts.room,
    party,
    // re-evaluated on every (re)connect: ask only for what we missed, and carry
    // the token in the query since a WS upgrade can't set headers. The proto
    // marker lets a host that serves other traffic on the same room recognize
    // party-db requests (docs/architecture.md §15); a PartyDbServer ignores it.
    query: () => {
      const token = tokenOf()
      const asked = [...resumes].map((r) => r.subscribes?.())
      const subscribes = asked.length && asked.every((frames) => frames !== undefined) ? asked.flat() : undefined
      // one cursor can't speak for two clients, so then the room sends everything
      const cursors = subscribes ? [] : [...resumes].map((r) => r.since?.())
      const cursor = cursors.length === 1 ? cursors[0] : undefined
      return {
        [PROTO_PARAM]: PROTO_VALUE,
        ...(subscribes ? { [SUBSCRIBE_PARAM]: JSON.stringify(subscribes) } : {}),
        ...(cursor === undefined ? {} : { since: String(cursor) }),
        ...(token ? { token } : {}),
      }
    },
    // a 1008 (policy violation) close is the server's auth verdict on the socket:
    // stop PartySocket re-dialing (it would just close-reconnect-close in a loop).
    // Every other code keeps the default reconnect (1006 network, 1011 server, …).
    shouldReconnectOnClose: (event) => event.code !== CLOSE_POLICY_VIOLATION,
  })
  // ...and surface it, so the app can prompt re-auth instead of watching a silent
  // dead socket. shouldReconnectOnClose above already ran on this same event, so
  // by the time we notify, the reconnect has been suppressed.
  const closeListeners = new Set<(code: number) => void>()
  socket.addEventListener('close', (event) => {
    for (const listener of closeListeners) listener(event.code)
    if (event.code !== CLOSE_POLICY_VIOLATION) return
    const error = new AuthError(event.reason || 'websocket closed by server auth policy (1008)', event.code)
    for (const listener of authListeners) listener(error)
  })
  return {
    subscribe(onBatch, opts) {
      const handler = (e: MessageEvent) => {
        const batch = parseFrame(e.data, isSequencedBatch)
        if (batch) onBatch(batch)
      }
      if (opts) resumes.add(opts)
      socket.addEventListener('message', handler)
      return () => {
        socket.removeEventListener('message', handler)
        if (opts) resumes.delete(opts)
      }
    },
    async send(batches) {
      // PartySocket.fetch builds the party URL for us (host/scheme/route) — the
      // same room the socket is connected to.
      const token = tokenOf()
      let releaseKeepalive: (() => void) | undefined
      try {
        let res: Awaited<ReturnType<typeof PartySocket.fetch>>
        try {
          const body = JSON.stringify(batches)
          if (opts.keepalive !== false) releaseKeepalive = claimKeepalive(body)
          res = await PartySocket.fetch(
            { host: opts.host, room: opts.room, party, query: { [PROTO_PARAM]: PROTO_VALUE } },
            {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                ...(token ? { authorization: `Bearer ${token}` } : {}),
              },
              body,
              ...(releaseKeepalive ? { keepalive: true } : {}),
            },
          )
        } catch (cause) {
          // the POST never got a response (offline, DNS, reset) — distinct from a
          // server verdict, and retriable.
          throw new TransportError('write request did not reach the server', { cause })
        }
        if (!res.ok) throw new WriteError(res.status, await toWriteReject(res))
        return await res.json()
      } finally {
        releaseKeepalive?.()
      }
    },
    // the SyncClient sends only while `isOpen`, and again on every open, so
    // PartySocket's own queue for sends made while connecting never holds one of ours.
    sendFrame(frame) {
      socket.send(JSON.stringify(frame))
    },
    isOpen: () => socket.readyState === socket.OPEN,
    onOpen(listener) {
      socket.addEventListener('open', listener)
      return () => socket.removeEventListener('open', listener)
    },
    onClose(listener) {
      closeListeners.add(listener)
      return () => closeListeners.delete(listener)
    },
    reconnect() {
      socket.reconnect()
    },
    isConnecting: () => socket.readyState === socket.CONNECTING,
    onAuthError(listener) {
      authListeners.add(listener)
      return () => authListeners.delete(listener)
    },
    // PartySocket.close() stops the re-dial as well as the connection. The auth
    // listeners go with it: a socket we hung up has no server verdict to report.
    close() {
      authListeners.clear()
      socket.close()
    },
  }
}

export function createPartyDb<const C extends readonly PartyCollectionConfig<any, string>[]>(
  transport: Transport,
  configs: C,
  options?: SyncClientOptions,
) {
  const client = new SyncClient(transport, options)
  const { db, persist, renew } = wireCollections(client, configs)
  const resetListeners = new Set<(reason: ResetReason) => void>()
  client.onReset((reason) => {
    renew()
    const failures: unknown[] = []
    for (const listener of resetListeners) {
      try {
        listener(reason)
      } catch (error) {
        failures.push(error)
      }
    }
    if (failures.length) throw failures.length === 1 ? failures[0] : new AggregateError(failures, 'more than one onReset listener threw')
  })
  return {
    db: db as DbOf<C>,
    // the mutationFn for cross-collection atomic writes via TanStack's
    // documented createTransaction({ mutationFn: persist }).
    persist,
    client,
    get isConnecting() {
      return transport.isConnecting?.() ?? false
    },
    // subscribe to a terminal auth rejection on the down-stream (a 1008 close):
    // the transport has stopped reconnecting, so re-auth is the app's move. No-op
    // (and an inert unsubscribe) for a transport without an auth-gated down path.
    onAuthError(listener: (error: AuthError) => void): () => void {
      return transport.onAuthError?.(listener) ?? (() => {})
    },
    // Start over under the identity the transport dials as next, such as after
    // the app signs in someone else. Every collection in `db` is replaced by a
    // fresh one that loads from a snapshot; a query built on an old one shows it
    // empty. Throws if the transport cannot reconnect.
    reset() {
      client.reset()
    },
    // Called after every reset: `reset()`'s ('requested'), or the room's when this
    // user's identity changed ('identity-changed'). Rebuild queries on the
    // collections now in `db`. Returns an unsubscribe.
    onReset(listener: (reason: ResetReason) => void): () => void {
      resetListeners.add(listener)
      return () => resetListeners.delete(listener)
    },
    // How many writes the server has not answered yet. An answer is a commit or a
    // rejection; the row streaming back is settlement, which `isPersisted` reports.
    pendingWrites(): number {
      return client.pendingWrites()
    },
    // Called with the new count each time `pendingWrites()` changes. Returns an
    // unsubscribe.
    onPendingWrites(listener: (count: number) => void): () => void {
      return client.onPendingWrites(listener)
    },
    // Resolves once every write sent before this call has been answered or has
    // failed. It never rejects: a failure reaches the app through `isPersisted`.
    whenIdle(): Promise<void> {
      return client.whenIdle()
    },
    // Have the browser ask before the page closes while a write is pending. Returns
    // a function that stops it.
    guardUnload(): () => void {
      return guardUnload(client)
    },
    close() {
      resetListeners.clear()
      client.close()
    },
  }
}
