import assert from 'node:assert/strict'
import { test } from 'node:test'
import { startConfiguredWorker, startWorker } from './worker.ts'

test('a webhook is authenticated, validated and deduplicated', async (t) => {
  const worker = await startConfiguredWorker()
  t.after(() => worker.close())
  const post = (path: string, token: string, body?: string, headers?: Record<string, string>) =>
    fetch(new URL(path, worker.url), {
      method: 'POST',
      body,
      headers: { Authorization: 'Bearer ' + token, ...headers },
    })
  const hook = '/v1/hooks/custom'
  const hookToken = 'HOOK_TOKEN-test'
  const body = '{"temperature":35, "sensor_id":9007199254740993}'
  const headers = {
    'Content-Type': 'application/json',
    'X-Event-Type': 'sensor',
    'Idempotency-Key': 'sensor-1',
  }
  assert.equal((await post(hook, 'wrong-role', body, headers)).status, 401)
  assert.equal((await post('/hooks/custom', hookToken)).status, 404)
  assert.equal((await post('/hooks/slack', hookToken)).status, 404)
  assert.equal((await post('/bridge/claim', hookToken)).status, 404)
  assert.equal((await post('/v1/hooks/unknown', hookToken, body, headers)).status, 404)
  assert.equal((await post(hook, hookToken, '{', headers)).status, 400)
  assert.equal((await post(hook, hookToken, 'x'.repeat(33 * 1024))).status, 413)
  assert.equal((await post('/v1/hooks/default', hookToken, body, headers)).status, 404)
  const received = await post(hook, hookToken, body, headers)
  assert.equal(received.status, 202)
  const receipt = await received.json()
  assert.equal(receipt.state, 'queued')
  assert.deepEqual(await (await post(hook, hookToken, body, headers)).json(), {
    ...receipt,
    duplicate: true,
  })
  assert.equal(
    (
      await post(hook, hookToken, 'temp=30&temp=40', {
        'Content-Type': 'application/x-www-form-urlencoded',
      })
    ).status,
    202,
  )
  assert.equal((await post(hook, hookToken, 'plain text')).status, 202)
})

test('custom webhook accepts HOOK_TOKEN via X-API-Key or X-Webhook-Token', async (t) => {
  const worker = await startConfiguredWorker()
  t.after(() => worker.close())
  const url = new URL('/v1/hooks/custom', worker.url)
  const post = (headers: Record<string, string>) =>
    fetch(url, { method: 'POST', headers: { 'Content-Type': 'text/plain', ...headers }, body: 'key-auth' })

  assert.equal((await post({})).status, 401)
  assert.equal((await post({ 'X-API-Key': 'wrong' })).status, 401)
  assert.equal((await post({ 'X-Webhook-Token': 'wrong' })).status, 401)

  const byApiKey = await post({ 'X-API-Key': 'HOOK_TOKEN-test' })
  assert.equal(byApiKey.status, 202)
  assert.equal((await byApiKey.json() as { state: string }).state, 'queued')

  const byWebhookToken = await post({
    'X-Webhook-Token': 'HOOK_TOKEN-test',
    'Idempotency-Key': 'header-auth-2',
  })
  assert.equal(byWebhookToken.status, 202)

  // Services that cannot put a space in Authorization still work; Bearer remains valid.
  assert.equal(
    (await post({ Authorization: 'Bearer HOOK_TOKEN-test', 'Idempotency-Key': 'header-auth-3' })).status,
    202,
  )
})

test('custom webhook returns 200 for authenticated empty verify pings', async (t) => {
  const worker = await startConfiguredWorker()
  t.after(() => worker.close())
  const url = new URL('/v1/hooks/custom', worker.url)
  // Default: no token → 401 (industry standard).
  const noAuth = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '' })
  assert.equal(noAuth.status, 401)
  const emptyJson = await fetch(url, {
    method: 'POST',
    headers: { Authorization: 'Bearer HOOK_TOKEN-test', 'Content-Type': 'application/json' },
    body: '',
  })
  assert.equal(emptyJson.status, 200)
  assert.deepEqual(await emptyJson.json(), { ok: true, verified: true })
  const emptyPlain = await fetch(url, {
    method: 'POST',
    headers: { Authorization: 'Bearer HOOK_TOKEN-test', 'Content-Type': 'text/plain' },
    body: '   ',
  })
  assert.equal(emptyPlain.status, 200)
})

test('?provider=zoho|agentinbox allows unauthenticated Verify URL without enqueue', async (t) => {
  const worker = await startConfiguredWorker()
  t.after(() => worker.close())
  const zoho = new URL('/v1/hooks/custom?provider=zoho&session=same-chat&http=200', worker.url)
  const empty = await fetch(zoho, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '' })
  assert.equal(empty.status, 200)
  assert.equal((await empty.json() as { verified: boolean }).verified, true)
  const ping = await fetch(zoho, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{"event":"ping"}',
  })
  assert.equal(ping.status, 200)
  assert.deepEqual(await worker.eventTargets(), [])
  // Real delivery still needs token even with provider=zoho.
  const real = await fetch(new URL('/v1/hooks/custom?provider=zoho&http=200', worker.url), {
    method: 'POST',
    headers: {
      Authorization: 'Bearer HOOK_TOKEN-test',
      'Content-Type': 'text/plain',
      'Idempotency-Key': 'zoho-real-1',
    },
    body: 'new mail',
  })
  assert.equal(real.status, 200)
  assert.equal((await real.json() as { state: string }).state, 'queued')
})

test('a stray second ? in the custom hook query is treated as &', async (t) => {
  const worker = await startConfiguredWorker()
  t.after(() => worker.close())
  const res = await fetch(new URL('/v1/hooks/custom?session=same-chat?provider=zoho?http=200', worker.url), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '',
  })
  assert.equal(res.status, 200)
  assert.equal((await res.json() as { verified: boolean }).verified, true)
})

test('provider=zoho never opens for malformed, empty or wrong credentials', async (t) => {
  const worker = await startConfiguredWorker()
  t.after(() => worker.close())
  const url = new URL('/v1/hooks/custom?provider=zoho&http=200', worker.url)
  const post = (headers: Record<string, string>) =>
    fetch(url, { method: 'POST', headers: { 'Content-Type': 'text/plain', ...headers }, body: 'evt' })
  const bad: Record<string, string>[] = [
    { Authorization: 'HOOK_TOKEN-test' },
    { Authorization: 'Basic abc' },
    { Authorization: 'Bearer' },
    { Authorization: 'Bearer wrong:token!' },
    { 'X-API-Key': '' },
    { 'X-Webhook-Token': ' ' },
    { 'X-API-Key': 'wrong' },
  ]
  for (const headers of bad) {
    const res = await post(headers)
    assert.equal(res.status, 401, JSON.stringify(headers))
  }
  // Wrong Bearer does not mask a valid X-API-Key.
  assert.equal((await post({ Authorization: 'Bearer wrong', 'X-API-Key': 'HOOK_TOKEN-test' })).status, 200)
  // Bearer with trailing space still authenticates.
  assert.equal((await post({ Authorization: 'Bearer HOOK_TOKEN-test ', 'Idempotency-Key': 'trail-1' })).status, 200)
})

test('open verify is bounded: duplicate provider, bad challenge, wrong paths', async (t) => {
  const worker = await startConfiguredWorker()
  t.after(() => worker.close())
  const u = (q: string) => new URL('/v1/hooks/custom' + q, worker.url)
  assert.equal((await fetch(u('?provider=zoho&provider=x'), { method: 'POST', body: 'x' })).status, 401)
  const ch = await fetch(u('?provider=zoho&challenge=abc123'))
  assert.equal(ch.status, 200)
  assert.equal(await ch.text(), 'abc123')
  assert.equal(ch.headers.get('X-Content-Type-Options'), 'nosniff')
  assert.equal((await fetch(u('?provider=zoho&challenge=%3Cscript%3E'))).status, 400)
  assert.equal((await fetch(u('?challenge=abc'))).status, 404)
  assert.equal((await fetch(new URL('/v1/hooks/custom-x?a=1?provider=zoho', worker.url), { method: 'POST', body: 'x' })).status, 404)
  const bad = await fetch(u('?http=201'), {
    method: 'POST', headers: { Authorization: 'Bearer HOOK_TOKEN-test' }, body: 'x',
  })
  assert.equal(bad.status, 400)
})

test('unauthenticated body without provider stays 401; wrong token 401', async (t) => {
  const worker = await startConfiguredWorker()
  t.after(() => worker.close())
  const url = new URL('/v1/hooks/custom', worker.url)
  const open = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain', 'Idempotency-Key': 'open-1' },
    body: 'should-not-queue',
  })
  assert.equal(open.status, 401)
  assert.deepEqual(await worker.eventTargets(), [])
  const wrong = await fetch(url, {
    method: 'POST',
    headers: { Authorization: 'Bearer wrong', 'Content-Type': 'text/plain' },
    body: 'nope',
  })
  assert.equal(wrong.status, 401)
})

test('custom webhook can return HTTP 200 for senders that reject 202', async (t) => {
  const worker = await startConfiguredWorker()
  t.after(() => worker.close())
  const res = await fetch(new URL('/v1/hooks/custom?http=200', worker.url), {
    method: 'POST',
    headers: { Authorization: 'Bearer HOOK_TOKEN-test', 'Content-Type': 'text/plain' },
    body: 'zoho-style',
  })
  assert.equal(res.status, 200)
  assert.equal((await res.json() as { state: string }).state, 'queued')
})

test('custom webhook can select a registered destination by name', async (t) => {
  const worker = await startConfiguredWorker()
  t.after(() => worker.close())
  await worker.registerFixtureChat('alerts room', 'alert-room-session')
  const post = (path: string) => fetch(new URL(path, worker.url), {
    method: 'POST',
    headers: {
      Authorization: 'Bearer HOOK_TOKEN-test',
      'Content-Type': 'text/plain',
      'Idempotency-Key': 'same-event',
    },
    body: 'hello',
  })

  const selected = await post('/v1/hooks/custom?destination=alerts%20room')
  assert.equal(selected.status, 202)
  const receipt = await selected.json() as { id: string; state: string }
  assert.equal(receipt.state, 'queued')
  assert.deepEqual(await worker.eventTargets(), [{ key: 'dest alerts%20room same-event', sessionId: 'alert-room-session' }])

  const unknown = await post('/v1/hooks/custom?destination=not-registered')
  assert.equal(unknown.status, 404)
  assert.match(await unknown.text(), /Unknown destination alias/)

  const malformed = await post('/v1/hooks/custom?destination=alerts%20room&destination=Notifications')
  assert.equal(malformed.status, 400)

  // The same source key remains independently usable for the default room and selected room.
  const defaultRoom = await post('/v1/hooks/custom')
  assert.equal(defaultRoom.status, 202)
  assert.deepEqual(await worker.eventTargets(), [
    { key: 'dest alerts%20room same-event', sessionId: 'alert-room-session' },
    { key: 'same-event', sessionId: 'same-chat' },
  ])
})

test('incomplete device configuration rejects a webhook before queuing it', async (t) => {
  const worker = await startWorker(undefined, { MUSE_REFRESH_TOKEN: '' })
  t.after(() => worker.close())
  const response = await fetch(new URL('/v1/hooks/custom', worker.url), {
    method: 'POST',
    headers: { Authorization: 'Bearer HOOK_TOKEN-test' },
    body: 'event',
  })
  assert.equal(response.status, 503)
})

test('a deployment without an initial chat rejects new webhooks until a chat is registered', async (t) => {
  const worker = await startWorker()
  t.after(() => worker.close())
  const response = await fetch(new URL('/v1/hooks/custom', worker.url), {
    method: 'POST',
    headers: { Authorization: 'Bearer HOOK_TOKEN-test' },
    body: 'event',
  })
  assert.equal(response.status, 503)
  assert.match(await response.text(), /register.*side chat/i)
})

test('the Worker has no browser setup routes', async (t) => {
  const worker = await startConfiguredWorker()
  t.after(() => worker.close())
  for (const path of ['/', '/setup', '/setup/', '/setup/setup.js']) {
    const response = await fetch(new URL(path, worker.url), { redirect: 'manual' })
    assert.equal(response.status, 404, path)
  }
})
