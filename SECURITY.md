# Security Policy

## Supported Versions

| Version | Supported |
| ------- | --------- |
| `2.1.x` | :white_check_mark: |
| `< 2.1.0` | :x: |

Only the latest `2.1.x` release line receives security updates.

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub issues, pull requests, or discussions.

To submit a confidential report:
1. Open the **Security** tab in the Hookmend repository on GitHub.
2. Choose **Advisories** and click **Report a vulnerability** to open a GitHub Private Vulnerability Report.
3. Include affected files/endpoints, reproduction steps, impact assessment, and any minimal proof-of-concept request/payload.

Please avoid posting sensitive exploit details or private email/phone contact info publicly; keep all disclosure communication inside GitHub Private Vulnerability Reporting. Reports are triaged on a best-effort basis by maintainers.

## Response Times

- **Acknowledgement:** Maintainers aim to acknowledge private vulnerability reports within **7 days** on a best-effort basis.
- **Remediation:** Fix timelines depend on severity and complexity; Hookmend is maintained on a best-effort basis and prioritizes active security fixes on the latest `2.1.x` release line.

## Threat Model & Implemented Controls

Hookmend assumes untrusted internet traffic on `POST /ingest/:sourceSlug`, untrusted downstream target URLs configured by operators, and authenticated operator access on `/api/*`. The following controls are implemented and regression-tested:

1. **Inbound Authentication & Replay Protection (`packages/api/src/adapters/`, `packages/api/src/routes/ingest.js`)**
   - Unparsed body bytes are captured via `express.raw()` before JSON parsing so signatures match the exact wire payload.
   - Dual adapters verify `HMAC-SHA256` digests with constant-time `crypto.timingSafeEqual`:
     - `generic-hmac`: **Replay protection** — authenticates `x-gateway-delivery-id` inside `x-gateway-signature` (`HMAC-SHA256` over `${timestamp}.${deliveryId}.${rawBody}` using exact header strings and exact raw body bytes), validates `x-gateway-delivery-id` against `/^[A-Za-z0-9_-]{8,128}$/` (`400 EVENT_ID_MISSING` / `EVENT_ID_INVALID`) so signed fields cannot be split two ways, rejects the legacy `${timestamp}.${rawBody}` format, and enforces a symmetric `±TIMESTAMP_TOLERANCE_SECONDS` (`±300s` default) replay window. Same-delivery-ID retries deduplicate via `{ sourceId, eventId }`, while distinct signed events with identical bodies are stored independently.
     - `github`: **Replay protection limitation** — verifies `x-hub-signature-256` over raw body bytes alongside `x-github-delivery` and `x-github-event`. Because GitHub signs only the request body and does not authenticate `X-GitHub-Delivery` or send a signed timestamp, a captured GitHub delivery can be replayed with a modified `X-GitHub-Delivery` header. Hookmend mitigates this while the original event remains in MongoDB via `rawBodyHash` lookup and a unique partial index on `{ sourceId, bodyDedupKey }` (returning `200 { deduplicated: true }`), but that protection expires after `EVENT_TTL_DAYS` removes terminal `delivered`/`dead` events. Treat this as a known limitation and restrict GitHub ingest endpoints with IP allow-listing (GitHub Meta webhook CIDRs) at your ingress/firewall layer.
   - Secret environment variable names and values are never echoed in error responses or logs.
   - **Ingest Secret Rotation (`v2.1.0`, `D59`):** Sources support an optional overlap window (`1..ROTATION_MAX_HOURS`, default & cap `168` hours) via `POST /api/sources/:id/rotation` and immediate emergency revoke via `POST /api/sources/:id/rotation/end`. Both adapters evaluate **every** candidate secret (`current` and active `previous`) with `HMAC-SHA256` and `crypto.timingSafeEqual` without early exit. Validation requires both secrets to be configured, `>= 32` bytes, and distinct (compared via `timingSafeEqual` on SHA-256 hashes). Responses and audit logs never expose env var names or secret values. Because secrets are read from `process.env`, introducing or updating an env var requires restarting the API process.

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
