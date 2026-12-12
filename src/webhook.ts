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
    openVerify?: boolean
  }
}

export function inbox(env: WorkerEnv['Bindings']) {
  return env.INBOX.getByName('personal')
}

async function decodeText(request: Request): Promise<string> {
  const media = request.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
  const body = await request.text()
  // Empty body is allowed so providers can Verify URL without a payload (AgentInbox, etc.).
  if (!body.trim()) return ''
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
  // ?provider=zoho without a token: answer before any body/header validation so
  // odd verify payloads (content types, headers) can't turn into 4xx.
  if (c.get('hookAuthenticated') !== true && c.get('openVerify') === true) {
    return c.json({ ok: true, verified: true, provider: 'open-verify' }, 200)
  }
  const type = c.req.header('X-Event-Type') ?? 'notification'
  const key = c.req.header('Idempotency-Key') ?? crypto.randomUUID()
  const destinationParams = new URL(c.req.url).searchParams.getAll('destination')
  const destinationName = destinationParams[0]
  const validDestinationName = (value: string) =>
    /^[\p{L}\p{N}][\p{L}\p{N}\p{M} ._-]{0,63}$/u.test(value)
  if (destinationParams.length > 1 || (destinationName !== undefined && !validDestinationName(destinationName))) {
    return c.text('Invalid destination parameter', 400)
  }
  const sessionParams = new URL(c.req.url).searchParams.getAll('session')
  const sessionId = sessionParams[0]
  if (sessionParams.length > 1 || (sessionId !== undefined && !sideChatId.test(sessionId))
    || (sessionId !== undefined && destinationName !== undefined)) {
    return c.text('Invalid session parameter (use one session or one destination)', 400)
  }
  if (!identifier.test(type) || !/^[!-~]{1,128}$/.test(key)) {
    return c.text('Invalid X-Event-Type or Idempotency-Key', 400)
  }
  const text = await decodeText(c.req.raw)
  const authenticated = c.get('hookAuthenticated') === true
  const openVerify = c.get('openVerify') === true
  // Empty body, or ?provider=zoho|agentinbox without token: reachability only, never enqueue.
  if (!authenticated) {
    if (openVerify) return c.json({ ok: true, verified: true, provider: 'open-verify' }, 200)
    return c.text('Unauthorized', 401)
  }
  if (!text.trim()) {
    return c.json({ ok: true, verified: true }, 200)
  }
  if (new TextEncoder().encode(text).length > 32 * 1024) return c.text('Event too large', 413)
  const parentId = c.req.header('X-MuseKnock-Parent')?.toLowerCase()
  // Scope custom idempotency to the named destination; same key may be used in different rooms.
  const idempotencyKey = sessionId ? `session:${sessionId}:${key}` : destinationName ? `${destinationName}:${key}` : key
  const receipt = await inbox(c.env).enqueue({
    source: 'custom', key: idempotencyKey, type, text, parentId, destinationName, sessionId,
  })
  if ('invalidBreaker' in receipt) return c.text('Correct CIRCUIT_BREAKER and retry', 503)
  if ('credentialStorageUnavailable' in receipt)
    return c.text('Credential storage is unavailable', 503)
  if ('missingDevice' in receipt) return c.text('Configure the Muse device first', 503)
  if ('noDestination' in receipt) return c.text('Register a destination side chat first', 503)
  if ('unknownSession' in receipt) {
    const missing = /not found/i.test(receipt.error)
    return c.text(`${missing ? 'Unknown side chat session' : 'Could not verify side chat'}: ${receipt.error}`, missing ? 404 : 503)
  }
  if ('unknownDestination' in receipt) return c.text('Unknown destination alias; register it in MuseKnock settings first', 404)
  if ('limited' in receipt) {
    c.header('Retry-After', '60')
    return c.text('Source rate limit reached', 429)
  }
  // Upstream uses 202 for new events. Some senders (e.g. Zoho Mail outgoing webhooks)
  // only accept HTTP 200 when validating the URL — opt in with ?http=200.
  const prefer200 = new URL(c.req.url).searchParams.get('http') === '200'
  const status = receipt.duplicate || prefer200 ? 200 : 202
  return c.json(receipt, status)
}
