// A `keepalive` fetch outlives the page that sent it, but the browser refuses one
// over its limits with a network error. The Fetch standard gives a document 64 KiB of
// keepalive bodies in flight, and Chromium allows a top-level page 256 such requests.
// The app's own beacons draw on the same limits, so writes stop well short of both.
const MAX_BYTES = 32 * 1024
const MAX_POSTS = 64

// module state, not per transport: every transport on a page shares the page's limits
let bytesInFlight = 0
let postsInFlight = 0

// Claim room for one keepalive body, or return undefined when it should go without.
// Call the returned release once the response body has been read: Chromium counts the
// request until then.
export function claimKeepalive(body: string): (() => void) | undefined {
  // a string is never longer than its UTF-8, so a large body skips the encode
  if (postsInFlight >= MAX_POSTS || body.length > MAX_BYTES) return undefined
  const bytes = new TextEncoder().encode(body).byteLength
  if (bytesInFlight + bytes > MAX_BYTES) return undefined
  bytesInFlight += bytes
  postsInFlight++
  return () => {
    bytesInFlight -= bytes
    postsInFlight--
  }
}
