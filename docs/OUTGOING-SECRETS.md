# Per-Source Outgoing Signing Secrets

## Why this exists

By default, Hookmend signs outgoing webhook deliveries for every source using one shared `OUTGOING_SIGNING_SECRET` environment variable. If two merchants receive webhooks from the same Hookmend instance, knowing that shared secret lets one merchant forge valid signatures for the other merchant's endpoint.

Per-source outgoing signing secrets are **optional** and **backwards compatible**. Sources without their own secret keep using the global `OUTGOING_SIGNING_SECRET`. The webhook header names and signed message format do not change.

## Threat model

- **Cross-merchant forgery:** Each source with its own secret produces HMAC-SHA256 signatures that cannot be verified with another source's secret or with the global secret.
- **Database disclosure:** Secrets are never stored in plaintext. Each value is encrypted at rest with AES-256-GCM using a key loaded only from the `OUTGOING_SECRETS_KEY` environment variable (32 bytes, base64-encoded).
- **Tampering & nonce reuse:** Each encryption generates a fresh random 12-byte IV. AES-256-GCM authentication tags detect ciphertext, IV, or tag modifications.
- **Secret leakage:** The plaintext secret is returned **once** on creation or rotation. `GET`, `PATCH`, lists, logs, and audit log entries never include the plaintext or the encrypted blob. Only `hasOutgoingSecret: true|false` is exposed.
- **Fail-closed startup:** If any source in MongoDB has `outgoingSecretEnc` stored and `OUTGOING_SECRETS_KEY` is missing or invalid, API and worker startup fail immediately. A source with `outgoingSecretEnc` never falls back to the global secret when delivering.

## Storage format

Each source document may include an optional `outgoingSecretEnc` object:

- `v`: format version (`1`)
- `iv`: 12-byte random IV (base64)
- `tag`: 16-byte GCM authentication tag (base64)
- `ct`: ciphertext of the UTF-8 plaintext secret (base64)

The plaintext secret itself is `32` random bytes encoded as `base64url` (43 characters).

## Admin API

All endpoints require `Authorization: Bearer <ADMIN_API_TOKEN>` and share the admin rate limit (`ADMIN_RATE_LIMIT_MAX` per window).

- `POST /api/sources` — accepts optional `generateOutgoingSecret: true`. If `true`, requires a valid `OUTGOING_SECRETS_KEY`, stores `outgoingSecretEnc`, and returns `outgoingSecret` **once** plus `hasOutgoingSecret: true`.
- `POST /api/sources/:slug/outgoing-secret/rotate` — validates `:slug`, generates and encrypts a new secret, replaces `outgoingSecretEnc`, records a `source.outgoing_secret_rotated` audit entry (without the secret), and returns `{ slug, hasOutgoingSecret: true, outgoingSecret }` **once**.
- `GET /api/sources`, `GET /api/sources/:id`, `PATCH /api/sources/:id` — never return `outgoingSecret` or `outgoingSecretEnc`; return `hasOutgoingSecret: true|false`.

## Delivery signing

Headers and signed string are unchanged:

- `x-hookmend-timestamp`: Unix epoch milliseconds
- `x-hookmend-signature`: `sha256=<64-char-lowercase-hex>`
- Signed input: `${timestamp}.${eventId}.${rawJsonBody}`

When `source.outgoingSecretEnc` is present, the worker decrypts it with `OUTGOING_SECRETS_KEY` and signs with that secret. When absent, the worker uses `OUTGOING_SIGNING_SECRET`. If decryption fails (missing/invalid/wrong key or tampered/malformed envelope), delivery throws non-retryable `OUTGOING_SECRET_DECRYPT_FAILED`, makes zero outbound HTTP calls, and moves the event directly to `dead` on attempt 1 without falling back to the global secret or logging key/plaintext/ciphertext.

## Rotation and limits

- **No overlap window:** Rotation replaces the stored secret immediately. There is no dual-signing period; update your receiver right after rotating (or retry any deliveries that fail with `401` during the switch).
- **No key-version rotation for `OUTGOING_SECRETS_KEY`:** Changing `OUTGOING_SECRETS_KEY` requires re-encrypting stored `outgoingSecretEnc` fields offline first.
- **No admin retrieval of old secrets:** Lost secrets cannot be read back; rotate to generate a new one.
