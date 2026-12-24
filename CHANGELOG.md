# Changelog

All notable changes to Hookmend are documented in this file.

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
