import type { Handler } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { identifier } from './identifiers.ts'
import { sideChatId } from './muse-device.ts'
import type { Inbox, MuseBindings } from './inbox.ts'

export type WorkerEnv = {
  Bindings: MuseBindings & {
    INBOX: DurableObjectNamespace<Inbox>
    HOOK_TOKEN?: string
    MCP_TOKEN?: string
    MCP_ADMIN_TOKEN: string
    MCP_RECOVERY_TOKEN?: string
    GITHUB_WEBHOOK_SECRET?: string
    X_OAUTH2_CLIENT_SECRET?: string
    SLACK_SIGNING_SECRET?: string
    LINE_CHANNEL_SECRET?: string
    TWILIO_AUTH_TOKEN?: string
    TELEGRAM_WEBHOOK_SECRET?: string
    WECOM_TOKEN?: string
    WECOM_ENCODING_AES_KEY?: string
    WECOM_CORP_ID?: string
  }
  Variables: {
    hookAuthenticated?: boolean
  }
}

export function inbox(env: WorkerEnv['Bindings']) {
  return env.INBOX.getByName('personal')
}

/** Returns null for an empty raw body (reachability ping); otherwise the event text. */
async function decodeText(request: Request): Promise<string | null> {
  const media = request.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
  const body = await request.text()
  // Empty or whitespace-only body: reachability ping (upstream-compatible), never enqueued.
  if (!body.trim()) return null
  if (media === 'application/json' || media?.endsWith('+json')) {
    try {
      JSON.parse(body)
      return body
    } catch {
      throw new HTTPException(400, { message: 'Invalid JSON' })
    }
  }
  if (media === 'application/x-www-form-urlencoded') {
    return JSON.stringify([...new URLSearchParams(body)])
  }
  if (!media || media === 'text/plain') return body
  throw new HTTPException(415, { message: 'Expected JSON, text/plain or URL-encoded form' })
}

export const customWebhook: Handler<WorkerEnv> = async (c) => {
  // Defense in depth: customHookAuth already rejects or answers unauthenticated requests.
  if (c.get('hookAuthenticated') !== true) return c.text('Unauthorized', 401)
  const params = new URL(c.req.url).searchParams
  const type = c.req.header('X-Event-Type') ?? 'notification'
  const key = c.req.header('Idempotency-Key') ?? crypto.randomUUID()
  const destinationParams = params.getAll('destination')
  const destinationName = destinationParams[0]
  const validDestinationName = (value: string) =>
    /^[\p{L}\p{N}][\p{L}\p{N}\p{M} ._-]{0,63}$/u.test(value)
  if (destinationParams.length > 1 || (destinationName !== undefined && !validDestinationName(destinationName))) {
    return c.text('Invalid destination parameter', 400)
  }
  const sessionParams = params.getAll('session')
  const sessionId = sessionParams[0]
  if (sessionParams.length > 1 || (sessionId !== undefined && !sideChatId.test(sessionId))
    || (sessionId !== undefined && destinationName !== undefined)) {
    return c.text('Invalid session parameter (use one session or one destination)', 400)
  }
  const httpParams = params.getAll('http')
  if (httpParams.length > 1 || (httpParams[0] !== undefined && httpParams[0] !== '200')) {
    return c.text('Invalid http parameter (only http=200)', 400)
  }
  const prefer200 = httpParams[0] === '200'
  if (!identifier.test(type) || !/^[!-~]{1,128}$/.test(key)) {
    return c.text('Invalid X-Event-Type or Idempotency-Key', 400)
  }
  const text = await decodeText(c.req.raw)
  // Authenticated empty body: reachability ping only, never enqueued.
  if (text === null) return c.json({ ok: true, verified: true }, 200)
  if (new TextEncoder().encode(text).length > 32 * 1024) return c.text('Event too large', 413)
  const parentId = c.req.header('X-MuseKnock-Parent')?.toLowerCase()
  // Scope idempotency per room. Raw keys cannot contain spaces, so these prefixes never
  // collide with an unscoped key or with each other.
  const idempotencyKey = sessionId !== undefined
    ? `session ${sessionId} ${key}`
    : destinationName !== undefined ? `dest ${encodeURIComponent(destinationName)} ${key}` : key
  const receipt = await inbox(c.env).enqueue({
    source: 'custom', key: idempotencyKey, type, text, parentId, destinationName, sessionId,
  })
  if ('invalidBreaker' in receipt) return c.text('Correct CIRCUIT_BREAKER and retry', 503)
  if ('credentialStorageUnavailable' in receipt)
    return c.text('Credential storage is unavailable', 503)
  if ('missingDevice' in receipt) return c.text('Configure the Muse device first', 503)
  if ('noDestination' in receipt) return c.text('Register a destination side chat first', 503)
  if ('unknownSession' in receipt) {
    return receipt.missing
      ? c.text('Unknown side chat session', 404)
      : c.text('Could not verify side chat', 503)
  }
  if ('unknownDestination' in receipt) return c.text('Unknown destination alias; register it in MuseKnock settings first', 404)
  if ('limited' in receipt) {
    c.header('Retry-After', '60')
    return c.text('Source rate limit reached', 429)
  }
  // Upstream uses 202 for new events; ?http=200 for senders that only accept 200.
  return c.json(receipt, receipt.duplicate || prefer200 ? 200 : 202)
}
