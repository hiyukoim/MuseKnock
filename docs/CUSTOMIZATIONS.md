# Fork customizations (hiyukoim/MuseKnock)

Branch: `feat/custom-destination-param`  
Upstream: [Code-Hex/MuseKnock](https://github.com/Code-Hex/MuseKnock)

This file lists differences from upstream that matter for operators and senders. Implementation lives mainly in `src/index.ts`, `src/webhook.ts`, `src/store.ts`, and `src/inbox.ts`.

## Custom webhook authentication

Secret name is still Worker binding **`HOOK_TOKEN`** (unchanged).

Accepted on `POST /v1/hooks/custom`:

| Header | Value | Notes |
| --- | --- | --- |
| `Authorization` | `Bearer <HOOK_TOKEN>` | Upstream-compatible |
| `X-API-Key` | `<HOOK_TOKEN>` | No space after a scheme; for senders that reject `Bearer …` |
| `X-Webhook-Token` | `<HOOK_TOKEN>` | Alternate name, same secret |

Any one matching header is enough. Wrong or missing credentials → `401`. Invalid Bearer shape → `400` (same idea as Hono bearer-auth).

MCP and other routes still use Bearer only.

## Per-request destination

| Query | Effect |
| --- | --- |
| *(omit)* | Active side chat (upstream) |
| `destination=<registered alias>` | Must already be registered in settings; else `404` |
| `session=<side chat session id>` | Verified with Muse before enqueue (10 min cache); missing → `404`, verify failure → `503` |

`destination` and `session` together, or repeated/invalid params → `400`.  
Idempotency keys are scoped: `destination:…` or `session:<id>:…` so the same source key can be used per room.

## HTTP 200 for picky validators

Default success status remains **202** (new) / **200** (duplicate), matching upstream.

Add query **`http=200`** so every successful enqueue returns **200** (body still JSON receipt). Needed when the sender’s URL check accepts only 200 (Zoho Mail outgoing webhooks: save fails unless the validation POST gets 200).

## Zoho Mail outgoing webhook checklist

1. Deploy this fork (auth headers + `http=200` + `session` must be on the live Worker).
2. URL example:  
   `https://YOUR-WORKER/v1/hooks/custom?session=<id>&http=200`
3. Configure a **custom header** with the Worker `HOOK_TOKEN` value:  
   `X-API-Key: <HOOK_TOKEN>` (or `X-Webhook-Token` / `Authorization: Bearer …` if Zoho allows a space).
4. Without (3), Zoho’s probe gets **401** and shows the URL as unreachable — the host is up; auth failed.
5. Zoho signs with `x-hook-secret` / `x-hook-signature` on later deliveries; this Worker does not yet verify those signatures (token auth only).

### AgentInbox (Zoho Agent Mail) Verify URL

AgentInbox **Verify URL** runs **before** custom headers can be set, and needs **2xx** ([docs](https://www.zoho.com/agentinbox/help/webhooks.html)). Default without a token remains **401** (normal).

**URL for Zoho / AgentInbox** (open verify + room + 200):

```
https://muse-knock-webhook.hiyukoim.workers.dev/v1/hooks/custom?session=<SESSION_ID>&provider=zoho&http=200
```

| Query | Effect |
| --- | --- |
| `provider=zoho` or `provider=agentinbox` | Unauthenticated probe → **200** `{ok,verified}` and **never enqueues** |
| (no provider, no token) | **401** (industry default) |
| token + body | Real event enqueued (after you add Custom headers) |

After Verify succeeds:

1. Add Custom header `X-API-Key: <HOOK_TOKEN>` (or `Authorization: Bearer <HOOK_TOKEN>`).
2. Create the webhook.
3. Real mail events need that header — without it they get 200 open-verify and **are not delivered to Muse**.

AgentInbox **Logs** usually appear only **after** the webhook is created; Verify-only failures often leave an empty log list.

## Docs

- English: `README.md` (custom webhook + per-request destination)
- Japanese: `README.ja.md`
- Ops: `docs/operations.md`, `docs/operations.ja.md`

## Deploy note

Production Worker `muse-knock-webhook` may be deployed from Muse’s local tree. Merging this branch into that deploy path (or redeploying from this fork) is required before new headers/`?session=` work in production.
