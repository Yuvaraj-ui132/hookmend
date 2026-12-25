# Changelog

All notable changes to Hookmend are documented in this file.

## [2.1.1] - 2026-12-25

### Security
- **Prevent secret environment variable name leaks (no behaviour change otherwise):**
  - `POST /api/simulate` now returns a generic `500 INTERNAL_ERROR` (`"Simulator secret not configured"`) and logs only `sourceSlug` when the source's secret env var is unset, instead of interpolating `source.secretEnvVar`.
  - Removed the `Secret Env` table column from the dashboard **Sources** page (`packages/dashboard/src/pages/Sources.jsx`); the create-source form input remains.
  - Added a shared `SOURCE_PUBLIC_PROJECTION` (`{ secretEnvVar: 0, previousSecretEnvVar: 0, outgoingSecretEnc: 0 }`) used via MongoDB aggregation in every public source query (`GET /api/sources`, `GET /api/sources/:id`, `POST /api/sources`, `PATCH /api/sources/:id`, `POST /api/sources/:id/rotation`, `POST /api/sources/:id/rotation/end`) with `serializeSource` as the second layer, ensuring `hasOutgoingSecret` and `rotation.active` remain accurate (fixes `GET /api/sources` previously returning `rotation.active: false` during an active rotation).
- **Outgoing-secret AES-256-GCM hardening:**
  - Decrypt failures on `source.outgoingSecretEnc` now throw a non-retryable `OUTGOING_SECRET_DECRYPT_FAILED` error (generic message, zero outbound HTTP calls, moves straight to `dead` on attempt 1 without retrying or echoing key/plaintext/ciphertext).
  - `parseOutgoingSecretsKey` now enforces canonical base64 (`Buffer.from(trimmed, 'base64').toString('base64') === trimmed`) in addition to strict character and 32-byte length checks.
  - Added `outgoingSecret`, `*.outgoingSecret`, `outgoingSecretEnc`, and `*.outgoingSecretEnc` to Pino's log redaction paths (`packages/common/src/logger.js`).
  - Extended `noEnvVarLeak.test.js` to assert future `validUntil` on `GET /api/sources` and `GET /api/sources/:id` during active rotation, and `active: false, validUntil: null` on both after `POST /api/sources/:id/rotation/end`.

## [2.1.0] - 2026-12-24

### Added
- **Ingest secret rotation with overlap window (`D59`):**
  - Additive optional fields on `sources`: `previousSecretEnvVar`, `previousSecretValidUntil` (sparse index), and `previousSecretLastUsedAt` (write-throttled to at most once per 60 s per source).
  - `github` and `generic-hmac` adapters accept either a single secret string or an ordered candidate list `[{ label: 'current', value }, { label: 'previous', value }]`, computing HMAC-SHA256 and `crypto.timingSafeEqual` for **every** candidate without early exit via `packages/api/src/adapters/secretCandidates.js`, returning `matchedSecret` (`'current'` or `'previous'`).
  - Ingest stores `verifiedWith` (`'current'` | `'previous'`) on event documents and silently ignores expired, missing, or `< 32`-byte previous secrets.
  - Admin endpoints: `POST /api/sources/:id/rotation` (validates `validForHours` integer `1..ROTATION_MAX_HOURS`, default/cap `168`; enforces `SECRET_NOT_CONFIGURED`, `SECRET_TOO_SHORT`, `SECRETS_IDENTICAL`, and `409 ROTATION_ACTIVE`; audits `source.rotation_started` with `{ validForHours }` only) and `POST /api/sources/:id/rotation/end` (idempotent emergency revoke; audits `source.rotation_ended`). Source endpoints expose only `rotation: { active, validUntil, previousSecretLastUsedAt }` (no env var names or values).
  - Dashboard **Sources** page shows active rotation badge, last-used timestamp (`not used yet` when unused), **End rotation** button with confirmation dialog, and a 5-step zero-downtime rotation guide.
  - Config: `ROTATION_MAX_HOURS` (default `168`) documented in `.env.example`.

## [2.0.0] - 2026-12-24

### BREAKING CHANGES
- **`generic-hmac` signature contract & delivery ID validation:**
  - `x-gateway-signature` must be `sha256=` followed by 64 lowercase hex characters of `HMAC-SHA256(secret, "${timestamp}.${deliveryId}.${rawBody}")` using the exact received `x-gateway-timestamp` and `x-gateway-delivery-id` header values and the exact raw body bytes (`Buffer.concat`).
  - The legacy `${timestamp}.${rawBody}` format is **not** accepted; `signGenericHmac` now requires a non-empty `deliveryId` and throws if omitted.
  - `x-gateway-delivery-id` must match `/^[A-Za-z0-9_-]{8,128}$/` so signed fields cannot be split ambiguously (missing -> `400 EVENT_ID_MISSING`; invalid -> `400 EVENT_ID_INVALID`).
  - The `github` adapter is unchanged because GitHub signs only the raw request body. See [SECURITY.md](SECURITY.md) for the replay-protection note and IP allow-listing recommendation.

### Fixed
- Fixed stale `signGenericHmac` call site and legacy header names in `packages/worker/scripts/exit-test-phase4.js` (Scenario A).
- Aligned root and workspace package manifest versions to `2.0.0` (major bump for breaking `generic-hmac` contract change; tag `v1.0.0` already exists and root `package.json` previously carried `1.1.0` on `feat/per-source-outgoing-secret`).
- Updated `packages/api/src/routes/health.js` default fallback version to `2.0.0`.

### Documentation
- Updated `docs/SPEC.md` (§7 error table, §9 adapter contract, Decision Log `D58`), `docs/INTEGRATION.md`, `README.md`, `CONTRIBUTING.md`, and `SECURITY.md` with the new contract, replay-protection guidance, and Node/Python/Java stdlib signing examples.
