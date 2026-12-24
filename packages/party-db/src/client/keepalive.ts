// A `keepalive` fetch outlives the page that sent it, but the browser refuses one over
// its limits, and that refusal looks the same as a network failure. The Fetch standard
// gives a document 64 KiB of keepalive bodies in flight. Chromium also allows a
// top-level page 256 such requests and 512 KiB of their URLs and headers. An error
// reporter's own keepalive requests draw on the same limits and can't be counted from
// here, so writes claim a small share of each.
const MAX_BYTES = 16 * 1024
const MAX_POSTS = 32

// module state, not per transport: every transport on a page shares the page's limits
let bytesInFlight = 0
let postsInFlight = 0

// Claim room for one keepalive body, or return undefined when it should go without.
// Call the returned release once the response body has been read: Chromium counts the
// request until then.
export function claimKeepalive(body: string): (() => void) | undefined {
  if (typeof TextEncoder === 'undefined') return undefined // jsdom, older React Native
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
