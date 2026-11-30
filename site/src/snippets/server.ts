import { routePartykitRequest } from 'partyserver'
import { PartyDbServer, getTokenFromRequest, type WriteIdentity } from '../../../src/server/index.ts'
import { notes, todos } from '../collections.ts'

declare function verify(token: string | null): Promise<WriteIdentity | null>
// ---
export class Room extends PartyDbServer {
  collections = [todos, notes]
  auth = (req: Request) => verify(getTokenFromRequest(req))
}

export default {
  fetch(req: Request, env: Cloudflare.Env) {
    return routePartykitRequest(req, env)
      ?? new Response('not found', { status: 404 })
  },
}
