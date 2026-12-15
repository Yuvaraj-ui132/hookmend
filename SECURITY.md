# Security Policy

## Supported Versions

| Version | Supported |
| ------- | --------- |
| `0.4.x` | :white_check_mark: |
| `< 0.4.0` | :x: |

Only the latest `0.4.x` release line on `master` receives security updates.

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub issues, pull requests, or discussions.

To submit a confidential report:
1. Open the **Security** tab in the Hookmend repository on GitHub.
2. Choose **Advisories** and click **Report a vulnerability** to open a GitHub Private Vulnerability Report.
3. Include affected files/endpoints, reproduction steps, impact assessment, and any minimal proof-of-concept request/payload.

Please avoid posting sensitive exploit details or private email/phone contact info publicly; keep all disclosure communication inside GitHub Private Vulnerability Reporting. Reports are triaged on a best-effort basis by maintainers.

## Response Times

- **Acknowledgement:** Maintainers aim to acknowledge private vulnerability reports within **7 days** on a best-effort basis.
- **Remediation:** Fix timelines depend on severity and complexity; Hookmend is maintained on a best-effort basis and prioritizes active security fixes on the latest `0.4.x` release line.

## Threat Model & Implemented Controls

Hookmend assumes untrusted internet traffic on `POST /ingest/:sourceSlug`, untrusted downstream target URLs configured by operators, and authenticated operator access on `/api/*`. The following controls are implemented and regression-tested:

1. **Inbound Authentication & Replay Protection (`packages/api/src/adapters/`, `packages/api/src/routes/ingest.js`)**
   - Unparsed body bytes are captured via `express.raw()` before JSON parsing so signatures match the exact wire payload.
   - Dual adapters verify `HMAC-SHA256` digests with constant-time `crypto.timingSafeEqual`:
     - `generic-hmac`: signs `${timestamp}.${deliveryId}.${rawBody}` (`x-gateway-signature` over `x-gateway-timestamp`, `x-gateway-delivery-id`, and raw body bytes), rejects any `x-gateway-delivery-id` containing `.` (`400 EVENT_ID_INVALID`) so signed fields stay unambiguously delimited, and enforces a symmetric `±TIMESTAMP_TOLERANCE_SECONDS` (`±300s` default) replay window. Same-delivery-ID retries deduplicate via `{ sourceId, eventId }`, while distinct signed events with identical bodies are stored independently.
     - `github`: verifies `x-hub-signature-256` over raw body bytes alongside `x-github-delivery` and `x-github-event`. Because GitHub does not sign `x-github-delivery` or include a signed timestamp, repeated `x-github-delivery` IDs deduplicate via `{ sourceId, eventId }`, and any identical `rawBodyHash` replayed under a different `x-github-delivery` ID is rejected as `200 { deduplicated: true }` (not stored or enqueued, with a warning logged) using both `rawBodyHash` lookup and a unique partial index on `{ sourceId, bodyDedupKey }`. This body-level replay protection for `github` lasts only while the original event document remains stored (before `EVENT_TTL_DAYS` TTL expiration removes terminal `delivered`/`dead` events).
   - Secret environment variable names and values are never echoed in error responses or logs.

2. **Outbound Downstream Signing (`packages/worker/src/delivery.js`)**
   - When `OUTGOING_SIGNING_SECRET` is configured, every outbound downstream `POST` carries `x-hookmend-timestamp` (epoch ms), `x-hookmend-event-id`, and `x-hookmend-signature: sha256=<hex>` (`HMAC-SHA256` over `${timestamp}.${eventId}.${rawJsonBody}` using the exact value in `x-hookmend-event-id`). Consumers must verify signatures against `${timestamp}.${eventId}.${rawBody}` (updated from legacy `${timestamp}.${rawBody}`).

3. **SSRF & Redirect Protection (`packages/common/src/downstreamUrl.js`, `packages/worker/src/delivery.js`)**
   - URL scheme (`http:`/`https:` only), embedded credentials rejection, hostname blocklist (`metadata.google.internal`, `0.0.0.0`), and `169.254.0.0/16` link-local metadata filtering run both at registration (`POST`/`PATCH /api/sources`) and at delivery time.
   - In production (`NODE_ENV=production` unless `ALLOW_PRIVATE_DOWNSTREAM=true`), loopback and private RFC1918/RFC4193/CGNAT ranges are blocked.
   - Connect-time DNS pinning via a single-shot lookup inside `undici.Agent` prevents DNS rebinding TOCTOU bypasses, and `redirect: 'manual'` treats `3xx` redirects as non-retryable failures (`DOWNSTREAM_REDIRECT`).

4. **NoSQL Injection, ReDoS & Query Hygiene (`packages/api/src/routes/admin.js`)**
   - Bracketed/operator query keys (`?status[$ne]=...`, `?$...`) and non-string query parameter values are rejected with `400 INVALID_QUERY`.
   - Body filter identifiers (`sourceId`, `eventType`, `driftFingerprint`, `slug`, `rejectionNote`) undergo explicit `typeof === 'string'` type checks before MongoDB queries.
   - Search terms escape all regex metacharacters (`[.*+?^${}()|[\]\\]`) and enforce a 200-character length cap before building `$regex` filters; pagination `limit` is strictly clamped to `1..100`.

5. **Prototype Pollution & Nesting Depth Limits (`packages/api/src/routes/ingest.js`)**
   - Immediately after `JSON.parse`, `sanitizePayload` recursively strips `__proto__` keys (preserving legitimate `constructor` and `prototype` payload fields) and rejects JSON structures exceeding `20` nesting levels with `400 INVALID_PAYLOAD`.

6. **HTTP Headers, Slowloris Timeouts & Rate Limiting (`packages/api/src/server.js`, `packages/api/src/main.js`)**
   - `app.disable('x-powered-by')` removes framework fingerprinting; `secureHeaders` emits `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, and `Cache-Control: no-store` globally on `/health`, `/ingest/:sourceSlug`, and `/api/*` (with `GET /api/sse` setting `Cache-Control: no-cache`).
   - `startApiApp` configures `server.headersTimeout = 15000` (15s) and `server.requestTimeout = 30000` (30s).
   - `express-rate-limit` protects `/ingest/:sourceSlug` (`INGEST_RATE_LIMIT_MAX`, keyed by `sourceSlug:ip`) and `/api/*` (`ADMIN_RATE_LIMIT_MAX`, keyed by IP).
   - `GET /health` caches readiness probes for `HEALTH_CACHE_MS` (`2000ms` default).

7. **Zero-Payload Privacy & Log Redaction (`packages/common/src/logger.js`, `packages/common/src/redact.js`)**
   - Pino logs strip `authorization`, `x-gateway-signature`, `x-hub-signature-256`, and `x-hookmend-signature` on both `req.headers` and `headers`.
   - Raw webhook `payload` and `headers` are excluded from both `/api/events` and `/api/events/:id` (`{ payload: 0, headers: 0 }`), from `/api/quarantine` (no `samplePayload`), from SSE ChangeStream projections (`{ payload: 0, headers: 0, rawBodyHash: 0 }`), and from operator UI screens.
   - When `ENABLE_AI=true`, `redactSchema` recursively strips `enum`, `const`, `default`, `examples`, `description`, `title`, and non-structural metadata (including inside object-valued `additionalProperties`) while preserving structural keywords. Only structural diff metadata and **field names** (never payload values) are sent to Gemini.
   - In MongoDB, quarantined events (with their stored payloads) have no TTL expiration (`expireAt`) and are kept until handled (for example, approved and delivered, or marked `dead` where `EVENT_TTL_DAYS` applies).

## Experimental Scope Notice

Hookmend is an experimental open-source webhook gateway reference implementation. It is **not** PCI-DSS compliant or certified for regulated financial/payment processing without independent security audit and deployment hardening.
