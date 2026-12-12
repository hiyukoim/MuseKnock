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

## Docs

- English: `README.md` (custom webhook + per-request destination)
- Japanese: `README.ja.md`
- Ops: `docs/operations.md`, `docs/operations.ja.md`

## Deploy note

Production Worker `muse-knock-webhook` may be deployed from Muse’s local tree. Merging this branch into that deploy path (or redeploying from this fork) is required before new headers/`?session=` work in production.
