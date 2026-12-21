# Hookmend Integration Guide

Verified against `hookmend` `v1.1.0` (single-container `start-cloud.js` entrypoint). All examples use placeholders only.

## a) Pushing Events (`POST /ingest/:sourceSlug`)

- **Endpoint:** `POST /ingest/:sourceSlug` (where `:sourceSlug` is an active source configured with `adapter: "generic-hmac"`).
- **Auth:** Raw-buffer `HMAC-SHA256` verified with `crypto.timingSafeEqual` using `process.env[source.secretEnvVar]` before JSON parsing. In production (`NODE_ENV` unset or anything other than `development`/`test`), a secret equal to `change-me` is treated as unconfigured (`500`).
- **Required headers (`generic-hmac`):**
  - `content-type: application/json`
  - `x-gateway-timestamp`: Unix epoch **milliseconds** (`Date.now()`). Rejected with `401 TIMESTAMP_STALE` if `|Date.now() - Number(header)| > TIMESTAMP_TOLERANCE_SECONDS * 1000` (default `300` s = `±5` min). Non-numeric/missing returns `400 INVALID_TIMESTAMP`.
  - `x-gateway-delivery-id`: unique event/delivery ID used for MongoDB deduplication (`{ sourceId, eventId }`). Required, max `200` chars, **must not contain `.`** (`400 EVENT_ID_MISSING` / `EVENT_ID_INVALID`).
  - `x-gateway-signature`: `sha256=<64-char-lowercase-hex>` computed as:
    `HMAC-SHA256(secret, "${timestamp}.${deliveryId}.${rawBody}")`
- **Event type:** Read from JSON body field `event` (required string, max `200` chars; `400 INVALID_PAYLOAD` if missing/too long).
- **Limits & sanitization:**
  - Body size: `MAX_BODY_SIZE` bytes (default `524288` = `512 KB`; `413` if exceeded). Must be a JSON object.
  - Nesting depth: max `20` levels (`400 INVALID_PAYLOAD`).
  - Forbidden keys: `__proto__` keys are stripped recursively.
  - Rate limits: `INGEST_IP_RATE_LIMIT_MAX` (default `500`/min per IP) and `INGEST_RATE_LIMIT_MAX` (default `100`/min per `sourceSlug:ip`).
  - Stored headers allow-list: only `x-request-id`, `x-github-delivery`, `x-github-event`, `x-gateway-delivery-id`, `x-gateway-timestamp`, `content-type` (signatures are never stored).
- **Example request (placeholders only):**

```http
POST /ingest/rayspay-merchant-123 HTTP/1.1
Content-Type: application/json
x-gateway-timestamp: 1766153645000
x-gateway-delivery-id: evt-payment-created-001
x-gateway-signature: sha256=<64-char-lowercase-hex>

{"event":"payment.created","paymentId":"<uuid>","amountPaise":10000,"currency":"INR"}
```

- **Response (`200 OK`):** `{ "ok": true, "eventId": "evt-payment-created-001", "deduplicated": false }` (or `deduplicated: true` on `E11000` duplicate `{ sourceId, eventId }`).

## b) Managing Sources (Admin REST API)

All `/api/**` routes require `Authorization: Bearer <ADMIN_API_TOKEN>` (SHA-256 + `timingSafeEqual`).

- **Create source:** `POST /api/sources`
  - Request fields:
    - `slug` (string, required, unique, matches `/^[a-z0-9][a-z0-9-]{1,40}$/`)
    - `name` (string, required, `<= 100` chars)
    - `adapter` (`"generic-hmac"` or `"github"`)
    - `secretEnvVar` (string, required, matches `/^[A-Z][A-Z0-9_]{2,63}$/` — **name of an env var already set on the hookmend process, NOT the secret value**)
    - `downstreamUrl` (string, required, validated by `validateDownstreamUrl`)
    - `generateOutgoingSecret` (boolean, optional — when `true`, requires `OUTGOING_SECRETS_KEY`, stores an AES-256-GCM encrypted per-source outgoing signing secret, and returns `outgoingSecret` **once** in the `201` response)
  - Response (`201 Created`): `{ _id, slug, name, adapter, downstreamUrl, active, hasOutgoingSecret, createdAt, updatedAt }` (plus `outgoingSecret` once when `generateOutgoingSecret: true`; `secretEnvVar` and `outgoingSecretEnc` are always hidden).
- **Rotate outgoing signing secret:** `POST /api/sources/:slug/outgoing-secret/rotate` — generates a new 32-byte base64url secret, replaces `outgoingSecretEnc` immediately (no overlap window), records an audit log entry without the secret, and returns `{ slug, hasOutgoingSecret: true, outgoingSecret }` once.
- **List / Get:** `GET /api/sources` (supports `slug`, `search`) and `GET /api/sources/:id` (always expose `hasOutgoingSecret: true|false`, never the secret).
- **Update:** `PATCH /api/sources/:id` — accepts `name`, `downstreamUrl`, `active` only (`secretEnvVar`, `adapter`, and `slug` cannot be changed).
- **Delete (soft):** `DELETE /api/sources/:id` — sets `active: false`.
- **One source per merchant at runtime:** **Yes, with one caveat.** MongoDB enforces uniqueness only on `slug`, not `secretEnvVar`, so you can create one source per merchant at runtime with its own `downstreamUrl` as long as they all reference a pre-configured env var (for example `RAYSPAY_INGEST_SECRET`). Per-merchant *ingest* secrets cannot be injected dynamically without restarting the container with new env vars.

## c) Outgoing Delivery, Signing, Retries & Replay

- **Headers sent to `downstreamUrl` (`POST`, `redirect: 'manual'`):**
  - `content-type: application/json`
  - `x-hookmend-event-id`: `event.eventId`
  - `x-hookmend-event-type`: `event.eventType`
  - `x-hookmend-attempt`: 1-based attempt number
  - When a signing secret is active (per-source encrypted secret if present, otherwise global `OUTGOING_SIGNING_SECRET`):
    - `x-hookmend-timestamp`: Unix epoch **milliseconds** (`String(Date.now())`)
    - `x-hookmend-signature`: `sha256=<hex>` computed as `HMAC-SHA256(secret, "${timestamp}.${eventId}.${rawJsonBody}")` where `rawJsonBody` is `JSON.stringify(event.payload)`
- **Global vs per-source secret:** Per-source outgoing signing secrets are optional and backwards compatible. Set `OUTGOING_SECRETS_KEY` (32 bytes base64), create sources with `generateOutgoingSecret: true`, or rotate with `POST /api/sources/:slug/outgoing-secret/rotate`. Rotation has **no overlap window** (the old secret stops signing immediately). Sources without `outgoingSecretEnc` continue using global `OUTGOING_SIGNING_SECRET`. See [docs/OUTGOING-SECRETS.md](./OUTGOING-SECRETS.md).
- **Retries & backoff (BullMQ):**
  - Max attempts: `PROCESS_EVENT_ATTEMPTS` (default `5`).
  - Backoff: exponential `min(2^attemptsMade * baseMs, maxMs)` (`PROCESS_EVENT_BACKOFF_BASE_MS`, default `1000` ms; `PROCESS_EVENT_BACKOFF_MAX_MS`, default `30000` ms).
  - Timeout: `DOWNSTREAM_TIMEOUT_MS` (default `10000` ms).
  - Retryable: `5xx`, `408`, `429`, and network errors/timeouts.
  - Non-retryable (straight to `dead`): `3xx` redirects (`DOWNSTREAM_REDIRECT`), SSRF blocks (`DOWNSTREAM_BLOCKED`), and all other `4xx`.
- **Dead-letter inspection & replay:**
  - Inspect: `GET /api/events?status=dead` and `GET /api/events/:id` (note: raw `payload` and `headers` are intentionally omitted from API responses).
  - Replay: `POST /api/events/:id/requeue` (only allowed when status is `dead` or `failed`; clears `expireAt`, increments `requeueSeq`, sets `requeue_pending`, and re-enqueues).

## d) Schema Validation & Drift

- **Brand-new event types without a schema are NOT quarantined.** When no active schema exists for `(sourceId, eventType)`, `packages/worker/src/processor.js` logs a warning (`No active schema found for event; proceeding without validation`) and delivers the event normally with `validated: false, schemaVersion: null`. Verified live with `payment.created`, `payment.authorized`, `payment.captured`, and `payment.refunded`.
- **Opting into strict validation (optional):** Pre-register v1 JSON Schemas via `POST /api/schemas` with `{ "sourceId": "<id>", "eventType": "payment.created", "schema": { ... } }` (returns `201`; `409 SCHEMA_EXISTS` if one already exists). Regexes use linear-time `re2js` (no lookaheads, lookbehinds, or backreferences). Once a schema exists, any payload mismatch is quarantined (`status: "quarantined"`) and triggers drift analysis (`proposals` → human `POST /api/proposals/:id/approve`).

## e) SSRF & Private Networks

Rules in `packages/common/src/downstreamUrl.js` and `packages/worker/src/delivery.js` (single-shot DNS pinning via `undici.Agent`, redirects disabled):

- **Always blocked (all environments, even with `ALLOW_PRIVATE_DOWNSTREAM=true`):** `0.0.0.0/8`, `100.64.0.0/10` (CGNAT), `169.254.0.0/16` (cloud IMDS), multicast (`224.0.0.0/4`, `ff00::/8`), reserved (`240.0.0.0/4`), `::`, `fe80::/10`, Teredo (`2001::/32`), hostname `metadata.google.internal`, non-`http(s)` schemes, and embedded URL credentials.
- **Blocked in production unless `ALLOW_PRIVATE_DOWNSTREAM=true`:** loopback (`127.0.0.0/8`, `::1`, `localhost`), RFC 1918 (`10/8`, `172.16/12`, `192.168/16`), `192.0.0.0/24`, `198.18.0.0/15`, `64:ff9b:1::/48`, `fc00::/7`, `fec0::/10`.
- **No per-host allow-list exists.** The only switch for Docker-network or `127.0.0.1` targets in production mode is the global boolean `ALLOW_PRIVATE_DOWNSTREAM=true` (or running `NODE_ENV=development`/`test`). It allows **all** RFC 1918 and loopback addresses while keeping IMDS/link-local/metadata/0.0.0.0 blocked.

## f) Runtime Needs & Verified Minimal Compose Stack

- **Backing services:** MongoDB 7 configured as a single-node replica set (`rs0`, required for ChangeStreams and approval transactions) and Redis 7 (for BullMQ).
- **Processes inside the container:** `start-cloud.js` runs `@hookmend/api` and `@hookmend/worker` together in one Node.js process sharing one MongoDB pool (`MONGO_MAX_POOL_SIZE`, default `5`). The React dashboard is **not** included or served.
- **Port & health endpoint:** Port `PORT` (default `3000`); `GET /health` returns `{ status: "ok" | "degraded", mongo, redis, sse, sseClients, version, uptime, timestamp }`.
- **Required env var names:** `MONGODB_URI`, `REDIS_URL`, `ADMIN_API_TOKEN` (`>= 24` chars and not `change-me` in production), plus one env var per source matching `source.secretEnvVar` (e.g., `RAYSPAY_INGEST_SECRET`).
- **Key optional env var names:** `NODE_ENV`, `PORT`, `OUTGOING_SIGNING_SECRET`, `OUTGOING_SECRETS_KEY` (required when any source uses a per-source outgoing secret), `ALLOW_PRIVATE_DOWNSTREAM`, `MONGO_MAX_POOL_SIZE`, `MAX_BODY_SIZE`, `TIMESTAMP_TOLERANCE_SECONDS`, `INGEST_RATE_LIMIT_MAX`, `INGEST_IP_RATE_LIMIT_MAX`, `TRUST_PROXY_HOPS`, `PROCESS_EVENT_ATTEMPTS`, `PROCESS_EVENT_BACKOFF_BASE_MS`, `PROCESS_EVENT_BACKOFF_MAX_MS`, `DOWNSTREAM_TIMEOUT_MS`, `EVENT_TTL_DAYS`, `ENABLE_AI`, `ENABLE_SIMULATOR_API`.

Verified minimal Compose example (initialize `rs0` with `host: 'mongo:27017'` so other containers on the Docker network reach the primary directly):

```yaml
services:
  mongo:
    image: mongo:7
    command: ["mongod", "--replSet", "rs0", "--bind_ip_all"]
    healthcheck:
      test:
        - CMD-SHELL
        - >-
          mongosh --quiet --eval "
          try {
            const s = rs.status();
            quit(s.ok === 1 && s.members.some(m => m.state === 1) ? 0 : 1);
          } catch (e) {
            rs.initiate({ _id: 'rs0', members: [{ _id: 0, host: 'mongo:27017' }] });
            quit(1);
          }"
      interval: 5s
      timeout: 10s
      retries: 15
      start_period: 5s

  redis:
    image: redis:7
    healthcheck:
      test: ["CMD", "redis-cli", "ping"]
      interval: 5s
      timeout: 5s
      retries: 12
      start_period: 5s

  hookmend:
    image: ghcr.io/yuvaraj-ui132/hookmend:vX.Y.Z
    depends_on:
      mongo:
        condition: service_healthy
      redis:
        condition: service_healthy
    ports:
      - "127.0.0.1:3000:3000"
    environment:
      NODE_ENV: production
      PORT: 3000
      MONGODB_URI: mongodb://mongo:27017/hookmend?replicaSet=rs0
      REDIS_URL: redis://redis:6379
      ADMIN_API_TOKEN: replace_with_at_least_24_char_random_token
      OUTGOING_SIGNING_SECRET: replace_with_random_outgoing_secret
      RAYSPAY_INGEST_SECRET: replace_with_random_ingest_secret
      ALLOW_PRIVATE_DOWNSTREAM: "true"
      MONGO_MAX_POOL_SIZE: 5
      ENABLE_AI: "false"
      ENABLE_SIMULATOR_API: "false"
    healthcheck:
      test: ["CMD", "node", "-e", "fetch('http://127.0.0.1:3000/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
      interval: 5s
      timeout: 5s
      retries: 15
      start_period: 15s
```

## g) Measured Memory (`docker stats`)

Measured locally against the Compose stack above after creating a source and ingesting + delivering 4 events (`payment.created`, `payment.authorized`, `payment.captured`, `payment.refunded`) to an in-network HTTP receiver (no Node heap flags set):

| Container | Memory Usage (`docker stats`) |
| --- | --- |
| `hookmend` (API + BullMQ worker, `MONGO_MAX_POOL_SIZE=5`) | `68.85 MiB` |
| `redis:7` | `10.55 MiB` |
| `mongo:7` (`rs0`) | `357.9 MiB` |

No explicit `--max-old-space-size` or JVM-style memory limit is configured in the image. A `256 MB`–`512 MB` container limit is comfortable for `hookmend` itself (it is designed for `512 MB` single-container tiers).
