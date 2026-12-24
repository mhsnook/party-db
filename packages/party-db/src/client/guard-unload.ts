import type { SyncClient } from './sync-client.ts'

// The part of `window` used here, typed by hand: this file is also typechecked
// against the workers runtime, which has no DOM types.
type Page = {
  document?: unknown
  addEventListener: (type: 'beforeunload', listener: (event: UnloadEvent) => void) => void
  removeEventListener: (type: 'beforeunload', listener: (event: UnloadEvent) => void) => void
}
type UnloadEvent = { preventDefault: () => void; returnValue: unknown }

// Have the browser ask before the page closes while a write is pending. Returns a
// function that stops it. Does nothing outside a browser page.
export function guardUnload(client: Pick<SyncClient, 'pendingWrites' | 'onPendingWrites'>): () => void {
  const page = globalThis as unknown as Page
  if (!page.document) return () => {}
  const ask = (event: UnloadEvent) => {
    event.preventDefault()
    event.returnValue = true // Chrome and Edge before 119 ignore preventDefault
  }
  // attached only while a write is pending: some browsers keep a page with a
  // `beforeunload` listener out of the back/forward cache
  const update = () => {
    if (client.pendingWrites()) page.addEventListener('beforeunload', ask)
    else page.removeEventListener('beforeunload', ask)
  }
  update()
  const off = client.onPendingWrites(update)
  return () => {
    off()
    page.removeEventListener('beforeunload', ask)
  }
}
