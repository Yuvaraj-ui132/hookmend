# Configuration Reference

All Hookmend configuration is driven by environment variables (see [`.env.example`](../.env.example) for local dev values). `MONGODB_URI` and `ADMIN_API_TOKEN` are required at runtime; any `NODE_ENV` value other than exact `development` or `test` (including unset) defaults to `production`, where `ADMIN_API_TOKEN` must be at least 24 characters and `change-me` values for `ADMIN_API_TOKEN` or source webhook secrets are rejected.

## Gateway API & Ingest

| Variable | Default | Description |
| --- | --- | --- |
| `MONGODB_URI` | `mongodb://localhost:27017/hookmend?directConnection=true` | MongoDB connection URI (replica set required for ChangeStreams). |
| `PORT` | `3000` | HTTP listen port for the Gateway API. |
| `TRUST_PROXY_HOPS` | `0` | Trusted reverse-proxy hops for rate-limit IP extraction (`0` ignores `X-Forwarded-For` to prevent spoofing; any deployment behind a reverse proxy must set this to `>= 1`, e.g. `1`). |
| `NODE_ENV` | `production` (when unset or not `development`/`test`) | Runtime environment (`production`, `development`, `test`). |
| `ADMIN_API_TOKEN` | *(required, no default)* | Bearer token for administrative REST and SSE endpoints (`.env.example` sets `change-me` for local dev). |
| `MAX_BODY_SIZE` | `524288` | Ingest body size limit in bytes (`512` KB). |
| `TIMESTAMP_TOLERANCE_SECONDS` | `300` | Allowed past/future clock skew for `generic-hmac` timestamps (seconds). |
| `INGEST_RATE_LIMIT_MAX` | `100` | Maximum ingest requests per client/source (`slug:ip`, IPv6 `/64`) per window. |
| `INGEST_IP_RATE_LIMIT_MAX` | `5x INGEST_RATE_LIMIT_MAX` (`500`) | IP-only ingest rate limit per window (runs before per-source limiter and body read, IPv6 `/64`). |
| `INGEST_RATE_LIMIT_WINDOW_MS` | `60000` | Ingest rate limiter window duration (ms). |
| `ADMIN_RATE_LIMIT_MAX` | `120` | Maximum administrative `/api/*` requests per client IP per window. |
| `ADMIN_RATE_LIMIT_WINDOW_MS` | `60000` | Administrative `/api/*` rate limiter window duration (ms). |
| `HEALTH_CACHE_MS` | `2000` | Cache TTL for `GET /health` responses (ms; `0` disables caching). |
| `MONGO_MAX_POOL_SIZE` | `5` | Maximum MongoDB connection pool size for API and worker clients. |
| `EVENT_TTL_DAYS` | `14` | TTL retention period for terminal `delivered` and `dead` events (days). |
| `LOG_LEVEL` | `info` | Pino logger level (`debug`, `info`, `warn`, `error`). |
| `GITHUB_WEBHOOK_SECRET` | `change-me` | Shared HMAC secret for the seeded `github-main` source. |
| `SIM_WEBHOOK_SECRET` | `change-me` | Shared HMAC secret for the seeded `sim-payments` source. |
| `ROTATION_MAX_HOURS` | `168` | Maximum ingest secret rotation overlap window in hours (capped at `168`). |

## Redis, Queues & Worker Delivery

| Variable | Default | Description |
| --- | --- | --- |
| `REDIS_URL` | `redis://localhost:6379` | Redis connection URL for BullMQ. |
| `QUEUE_PREFIX` | `hookmend` | Key prefix for BullMQ queues (`process-event`, `analyze-drift`). |
| `WORKER_CONCURRENCY` | `5` | Concurrent event jobs processed per worker. |
| `PROCESS_EVENT_ATTEMPTS` | `5` | Maximum delivery attempts per event. |
| `PROCESS_EVENT_BACKOFF_BASE_MS` | `1000` | Initial exponential backoff delay (ms). |
| `PROCESS_EVENT_BACKOFF_MAX_MS` | `30000` | Maximum exponential backoff delay cap (ms). |
| `DOWNSTREAM_TIMEOUT_MS` | `10000` | Downstream HTTP delivery request timeout (ms). |
| `ALLOW_PRIVATE_DOWNSTREAM` | `false` | Allow loopback/private IPs downstream (development/test only). |
| `OUTGOING_SIGNING_SECRET` | *(empty string)* | When set, signs downstream POSTs with `x-hookmend-signature` (`HMAC-SHA256` over `${timestamp}.${eventId}.${rawBody}` using `x-hookmend-event-id`; consumers must include `x-hookmend-event-id` in verification). |
| `OUTGOING_SECRETS_KEY` | *(empty string)* | Optional AES-256-GCM master key (32 bytes, canonical base64) for encrypting per-source outgoing signing secrets. Required at startup if any source stores `outgoingSecretEnc`, or when generating/rotating one. |
| `RECONCILE_INTERVAL_MS` | `300000` | Background reconciliation scan interval (ms). |
| `RECONCILE_MIN_AGE_MS` | `60000` | Minimum event age before reconciliation sweeps pick it up (ms). |
| `RECONCILE_BATCH` | `500` | Batch size per reconciliation pass. |
| `STALE_JOB_THRESHOLD_MS` | `300000` | Threshold before stale in-flight events are moved to `requeue_pending` (ms). |
| `WORKER_LOCK_DURATION_MS` | `30000` | BullMQ worker lock duration (ms). |
| `WORKER_STALLED_INTERVAL_MS` | `30000` | BullMQ worker stalled check interval (ms). |
| `WORKER_MAX_STALLED_COUNT` | `1` | Maximum stalled counts before failure. |

## Schema Validation, Replay & AI

| Variable | Default | Description |
| --- | --- | --- |
| `ENABLE_AI` | `false` | Enable Google Gemini schema proposals (`false` uses deterministic baseline only). |
| `GEMINI_API_KEY` | *(empty string)* | Google Gen AI API key (required when `ENABLE_AI=true`). |
| `GEMINI_MODEL` | `gemini-3.8-flash` | Configurable Gemini model ID used for redacted schema analysis. |
| `GEMINI_RPM_LIMIT` | `10` | Gemini API requests-per-minute cap. |
| `GEMINI_RPD_LIMIT` | `100` | Gemini API requests-per-day cap. |
| `MAX_SCHEMA_BYTES` | `102400` | Maximum byte size allowed for JSON Schema contracts. |
| `REPLAY_MAX_EVENTS` | `1000` | Maximum quarantined events replayed per schema check. |

## Dashboard, SSE & Simulator

| Variable | Default | Description |
| --- | --- | --- |
| `SSE_HEARTBEAT_MS` | `25000` | Interval between SSE keep-alive comments (ms). |
| `MAX_SSE_CLIENTS` | `20` | Maximum concurrent SSE dashboard clients per API process. |
| `DASHBOARD_ORIGINS` | `http://localhost:5173` | Allowed CORS origins for administrative `/api/*` routes. |
| `ENABLE_SIMULATOR_API` | `false` | Enable `POST /api/simulate` for dashboard demo dispatch. |
| `SIMULATOR_SOURCES` | `sim-payments` | Comma-separated source slugs allowed on `POST /api/simulate`. |
