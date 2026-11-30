# Hookmend — Self-Healing Webhook Gateway

A webhook gateway that verifies, stores, validates, and delivers webhooks while quarantining schema drift for human-approved repair and replay.

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![CI](https://github.com/Yuvaraj-ui132/hookmend/actions/workflows/ci.yml/badge.svg)](https://github.com/Yuvaraj-ui132/hookmend/actions/workflows/ci.yml)

---

## Highlights

- **374 automated tests (`34` files)** passing locally via `npm test` (`Node.js >= 20`, Vitest, in-memory MongoDB/HTTP/component suites).
- **7/7 Docker chaos scenarios passing** on commit `dc1bf74` (worker `SIGKILL` recovery, Redis stop and `FLUSHALL` recovery, 100-way concurrent dedup, downstream `503` retries and dead-letter requeue, AI `429` fallback).
- **7,045/7,045 events accepted and delivered (`0` errors, `0` dead)** up to `100` RPS in staged load tests on commit `f1a215d` (`499.7` events/min baseline, `2,030 ms` queue drain).
- **Raw-body HMAC ingest:** Timing-safe `HMAC-SHA256` signature verification (`crypto.timingSafeEqual`), timestamp replay guard, and MongoDB compound unique deduplication (`(sourceId, eventId)`, `E11000`) before returning `HTTP 200`.
- **At-least-once delivery & SSRF defense:** BullMQ retries with exponential backoff, `x-hookmend-event-id` consumer dedup headers, connect-time DNS pinning via `undici.Agent` (`isBlockedAddress`), and manual redirect rejection.
- **Human-approved schema fixes:** Quarantines drifted payloads instead of dropping them or returning `4xx`, generates value-free structural diffs and candidate schemas (plus optional redacted Gemini synthesis), runs in-memory replay checks, and promotes approved schemas in a MongoDB transaction.

---

## The Problem

Webhook providers change payloads without notice—adding fields, changing primitive types, or removing required keys. Downstream consumers either throw `500`s and drop events or fail schema checks and lose retries. Teams end up digging through logs under incident load to patch parsers and manually ask providers for replays.

---

## What It Does

Hookmend intercepts incoming webhooks and executes this pipeline:

1. **Raw Body Verification:** Computes `HMAC-SHA256` signatures over the unparsed request buffer using `crypto.timingSafeEqual` and checks request timestamps against `TIMESTAMP_TOLERANCE_SECONDS`.
2. **Idempotent Deduplication:** Writes events behind a MongoDB compound unique index (`sourceId` + `eventId`), returning `HTTP 200` with `deduplicated: true` on `E11000` duplicates.
3. **Durable Persistence & Enqueue:** Persists events as `received` in MongoDB before returning `200 OK`, then enqueues a job onto the BullMQ `process-event` queue using fail-fast Redis producer settings.
4. **JSON Schema Validation:** Evaluates payloads in the worker against the source's active JSON Schema (Draft-07) using Ajv.
5. **Quarantine on Drift:** Moves mismatched payloads to `quarantined`, computes a canonical `driftFingerprint`, and enqueues structural analysis rather than rejecting the webhook with `4xx`.
6. **Baseline Schema Synthesis:** Automatically generates a backward-compatible candidate Draft-07 schema covering widened types or added/missing fields.
7. **Optional Redacted AI Proposal:** When `ENABLE_AI=true`, sends only structural diffs (field paths and inferred types, never payload values or PII) to Google Gemini and falls back cleanly if Gemini is disabled or rate-limited.
8. **Operator Review & Replay:** Operators inspect structural diffs in the React dashboard, test the candidate schema in memory against up to `REPLAY_MAX_EVENTS` quarantined events, and edit if needed.
9. **Transactional Promotion & Redelivery:** Approving a proposal runs a MongoDB transaction that deactivates the old schema, activates the new version, and moves matching quarantined events to `requeue_pending` for redelivery.
10. **Periodic Reconciliation:** A background loop inside the worker catches unenqueued `received`, `requeue_pending`, and stale `processing`/`failed` events after queue restarts or Redis flushes.

---

## How to See the Demo

No recorded demo GIF is currently included in the repository; you can run the interactive walkthrough locally:

1. Complete the [Quickstart](#quickstart) steps below with `ENABLE_SIMULATOR_API=true` in `.env` and run `npm run seed`.
2. Open the dashboard at [http://localhost:5173](http://localhost:5173) and sign in with `ADMIN_API_TOKEN` (default `change-me`).
3. Click **Guided Demo** (`/demo`) in the sidebar (or open **Simulator** (`/simulator`)) to dispatch synthetic payment-shaped webhooks with a drift preset (such as `add_currency` or `all`).
4. Open **Quarantine** (`/quarantine`) and **Proposals** (`/proposals`) to inspect the value-free structural diff, run candidate validation replay against quarantined events, and click **Approve** to atomically activate the new schema and redeliver waiting events.
5. Watch live status transitions on `/` (Overview), `/feed` (Live Feed), or **Status** (`/status`). Raw payload values stay hidden in the dashboard unless you explicitly trigger **Reveal payload** on an event detail view.

---

## Architecture

```mermaid
graph TB
    subgraph External [External Webhook Producers]
        GH[GitHub Webhooks]
        SIM[Webhook Simulator]
    end

    subgraph GatewayAPI [Gateway API - Express 5]
        RL[express-rate-limit]
        RAW[Raw Body Buffer Parser]
        ADAPT[Provider Adapters: github / generic-hmac]
        ING[POST /ingest/:sourceSlug]
        ADMIN[Admin REST API: /api/*]
        SSE_HUB[Shared ChangeStream SSE Hub]
    end

    subgraph Queues [Redis / BullMQ]
        Q_PROC[process-event queue]
        Q_DRIFT[analyze-drift queue]
    end

    subgraph Workers [Async Background Workers]
        PEW[process-event worker: Ajv validate & DNS-pinned delivery]
        ADW[analyze-drift worker: diff, baseline/Gemini proposal, replay]
        RECON[Reconciliation Loop]
        DLH[Failed Hook / Dead-Letter Handler]
    end

    subgraph Downstream [Downstream Consumers]
        TARGET[Target Webhook Endpoint]
    end

    subgraph Storage [MongoDB Replica Set]
        COL_SRC[(sources)]
        COL_EVT[(events - TTL on expireAt)]
        COL_SCH[(schemas - partial active index)]
        COL_PROP[(proposals - partial pending index)]
        COL_AUDIT[(audit_log)]
    end

    subgraph Frontend [Operator Dashboard]
        UI[React 18 + Vite 5 SPA]
    end

    GH -->|POST raw body + x-hub-signature-256| RL
    SIM -->|POST raw body + x-gateway-signature| RL
    RL --> RAW
    RAW --> ADAPT
    ADAPT --> ING
    ING -->|1. Lookup source| COL_SRC
    ING -->|2. Insert event, catch E11000| COL_EVT
    ING -->|3. Enqueue job| Q_PROC
    ING -->|4. Return 200 OK| External

    Q_PROC --> PEW
    PEW -->|Fetch active schema| COL_SCH
    PEW -->|Validation OK: HTTP POST, no 3xx redirect| TARGET
    PEW -->|Validation Drift: status quarantined| COL_EVT
    PEW -->|Enqueue drift analysis| Q_DRIFT
    PEW -->|Max Attempts / Blocked URL| DLH
    DLH -->|status: dead + expireAt| COL_EVT

    Q_DRIFT --> ADW
    ADW -->|Read quarantined events & run replay| COL_EVT
    ADW -->|Insert proposal| COL_PROP

    ADMIN -->|Approve proposal, replay & requeue| Storage
    RECON -->|Poll received, requeue_pending & stale jobs| Q_PROC

    Storage -.->|ChangeStream| SSE_HUB
    SSE_HUB -->|SSE Stream| UI
    UI -->|Admin Actions| ADMIN
```

### Component Summary

| Component | Package / Path | Primary Technology | Responsibility |
| --- | --- | --- | --- |
| Ingest & Admin API | `packages/api` | Express 5, Node.js | Signature verification, deduplication, raw body buffering, event persistence, admin REST & SSE endpoints. |
| Event & Drift Workers | `packages/worker` | BullMQ, Ajv, Undici, `@google/genai`, ioredis | Schema validation, DNS-pinned HTTP delivery, backoff retries, reconciliation loop, structural diffing, baseline/Gemini proposal synthesis, replay, dead-letter transitions. |
| Shared Core | `packages/common` | Node.js, Ajv, MongoDB driver, Pino | Status constants, redacted logger, diff/fingerprint/baseline/replay helpers, ChangeStream SSE watcher, SSRF IP/URL validator. |
| Storage | `infra/docker-compose.yml` | MongoDB 7 (`rs0` replica set) | Compound unique dedup index, partial active schema & pending proposal indexes, TTL retention on `delivered`/`dead` events. |
| Message Broker | `infra/docker-compose.yml` | Redis 7 | BullMQ queues (`process-event`, `analyze-drift`) and retry backoff schedules. |
| Dashboard | `packages/dashboard` | React 18, Vite 5, React Router 6 | Live event stream (SSE), quarantine review, schema diff & replay UI, sources/schemas CRUD, simulator & guided demo. |
| Simulator | `packages/simulator` | Node.js | Synthetic payment-shaped webhook sender with drift presets and mock downstream receiver. |

---

## Quickstart

### Prerequisites

- **Node.js** `>= 20` and **npm**
- **Docker Engine** & **Docker Compose** (for local MongoDB 7 replica set + Redis 7)

### 1. Install and Configure

```bash
git clone https://github.com/Yuvaraj-ui132/hookmend.git
cd hookmend
npm install
cp .env.example .env
```

> Set `ENABLE_SIMULATOR_API=true` in `.env` if you want to trigger webhooks from the dashboard **Simulator** or **Guided Demo** pages.

### 2. Start MongoDB & Redis and Seed Sample Sources

```bash
docker compose -f infra/docker-compose.yml up -d
npm run seed
```

### 3. Run the 4 Local Processes

Start the downstream receiver, BullMQ worker, Gateway API, and React dashboard (in separate terminals, or background jobs in your shell):

```bash
# Terminal 1: mock downstream webhook consumer (port 4001)
node packages/simulator/src/receiver.js

# Terminal 2: BullMQ processor, drift worker, and reconciliation loop
node packages/worker/src/main.js

# Terminal 3: Express 5 API gateway and admin/SSE server (port 3000)
npm run dev

# Terminal 4: Vite operator dashboard (port 5173)
npm run dev:dashboard
```

Open [http://localhost:5173](http://localhost:5173) and sign in with `ADMIN_API_TOKEN` from `.env` (default in `.env.example`: `change-me`).

---

## Configuration

All configuration is read from environment variables. Defaults in `.env.example`:

| Environment Variable | Default Value | Description |
| --- | --- | --- |
| `MONGODB_URI` | `mongodb://localhost:27017/hookmend?directConnection=true` | MongoDB connection URI (replica set required for ChangeStreams). |
| `PORT` | `3000` | HTTP listen port for the Gateway API. |
| `NODE_ENV` | `development` | Runtime environment (`development`, `production`, `test`). |
| `MAX_BODY_SIZE` | `524288` | Ingest body size limit in bytes (512 KB). |
| `TIMESTAMP_TOLERANCE_SECONDS` | `300` | Maximum allowed skew for incoming request timestamps (seconds). |
| `INGEST_RATE_LIMIT_MAX` | `100` | Maximum ingest requests per window per client. |
| `INGEST_RATE_LIMIT_WINDOW_MS` | `60000` | Duration for ingest rate limiter window (ms). |
| `EVENT_TTL_DAYS` | `14` | Retention period for `delivered` and `dead` events (days). |
| `LOG_LEVEL` | `info` | Pino log level (`debug`, `info`, `warn`, `error`). |
| `GITHUB_WEBHOOK_SECRET` | `change-me` | Shared HMAC secret for GitHub webhook verification. |
| `SIM_WEBHOOK_SECRET` | `change-me` | Shared HMAC secret for synthetic webhook simulator. |
| `REDIS_URL` | `redis://localhost:6379` | Redis connection URL for BullMQ. |
| `QUEUE_PREFIX` | `hookmend` | Key prefix for BullMQ Redis queues. |
| `WORKER_CONCURRENCY` | `5` | Concurrent event jobs per worker process. |
| `PROCESS_EVENT_ATTEMPTS` | `5` | Maximum delivery retry attempts. |
| `PROCESS_EVENT_BACKOFF_BASE_MS` | `1000` | Initial exponential backoff delay (ms). |
| `PROCESS_EVENT_BACKOFF_MAX_MS` | `30000` | Maximum backoff delay cap (ms). |
| `DOWNSTREAM_TIMEOUT_MS` | `10000` | Downstream HTTP request timeout (ms). |
| `RECONCILE_INTERVAL_MS` | `300000` | Periodic reconciliation scan interval (ms). |
| `RECONCILE_MIN_AGE_MS` | `60000` | Minimum event age before reconciliation (ms). |
| `RECONCILE_BATCH` | `500` | Batch size for reconciliation queries. |
| `STALE_JOB_THRESHOLD_MS` | `300000` | Age threshold to re-enqueue stuck in-flight jobs (ms). |
| `ADMIN_API_TOKEN` | `change-me` | Bearer token for administrative REST and SSE endpoints. |
| `ENABLE_AI` | `false` | Enable Google Gemini schema proposals (`false` uses baseline only). |
| `GEMINI_API_KEY` | *(empty string)* | Google Gen AI API key. |
| `GEMINI_MODEL` | `gemini-2.0-flash` | Gemini model ID in `.env.example` / `config.js`. **Note:** Google shut down `gemini-2.0-flash` on June 1, 2026; override with an active model ID when enabling AI. |
| `GEMINI_RPM_LIMIT` | `10` | Gemini API request-per-minute throttle. |
| `GEMINI_RPD_LIMIT` | `100` | Gemini API request-per-day throttle. |
| `MAX_SCHEMA_BYTES` | `102400` | Maximum byte size for JSON schemas. |
| `REPLAY_MAX_EVENTS` | `1000` | Cap on quarantined events replayed per schema check. |
| `SSE_HEARTBEAT_MS` | `25000` | Interval between SSE heartbeat comments (ms). |
| `MAX_SSE_CLIENTS` | `20` | Maximum concurrent SSE dashboard clients. |
| `DASHBOARD_ORIGINS` | `http://localhost:5173` | Allowed CORS origins for admin routes. |
| `ENABLE_SIMULATOR_API` | `false` | Enable `POST /api/simulate` for dashboard demo dispatch. |
| `SIMULATOR_SOURCES` | `sim-payments` | Comma-separated source slugs allowed for `/api/simulate`. |
| `ALLOW_PRIVATE_DOWNSTREAM` | `false` | Allow loopback/private IPs downstream (development/test only). |
| `WORKER_LOCK_DURATION_MS` | `30000` | BullMQ worker lock duration (ms). |
| `WORKER_STALLED_INTERVAL_MS` | `30000` | BullMQ worker stalled check interval (ms). |
| `WORKER_MAX_STALLED_COUNT` | `1` | Maximum stalled counts before failure. |

---

## Testing

No linter script is configured in `package.json`. GitHub Actions (`.github/workflows/ci.yml`) runs `npm ci`, `npm test`, `npm run build:dashboard`, `npm audit --omit=dev --audit-level=high`, all Docker phase exit tests (`phase1`–`phase4`), and chaos scenarios `C1,C2,C4` against Docker MongoDB 7 + Redis 7.

| Command | Scope | What It Verifies |
| --- | --- | --- |
| `npm test` | **34 files, 374 tests** (Vitest, no Docker needed) | `api` (`11` files), `common` (`10` files), `dashboard` (`7` files), `worker` (`6` files): HMAC adapters, routes, contract checks, diff/baseline/replay, SSRF URL & DNS pinning, reconciliation, UI components, zero-payload DOM scan. |
| `npm run build:dashboard` | Vite build (`packages/dashboard`) | Production bundle build of the React 18 SPA. |
| `npm audit --omit=dev --audit-level=high` | Production dependencies | Fails only on high/critical runtime advisories (exits `0`). |
| `npm run exit-test:phase1` | Integration (Docker required) | Raw-body HMAC verification, MongoDB persistence, dedup. |
| `npm run exit-test:phase2` | Integration (Docker required) | BullMQ dispatch, Ajv validation, downstream HTTP delivery & retries. |
| `npm run exit-test:phase3a` | Integration (Docker required) | Drift quarantine, baseline schema synthesis, AI fallback, atomic promotion. |
| `npm run exit-test:phase3b` | Integration (Docker required) | Shared ChangeStream SSE hub, SSRF guards, simulator endpoint, dashboard API. |
| `npm run exit-test:phase4` | Integration (Docker required) | End-to-end delivery, reconciliation recovery, dead-letter handling. |
| `npm run chaos` | Fault injection (Docker required) | Scenarios C1–C7 (`worker SIGKILL`, Redis outage/`FLUSHALL`, dedup race, 503 retries/requeue, AI 429 fallback). |
| `npm run load-test` | Staged load (Docker required) | Throughput, `p50`/`p95`/`p99`/max ingest latency, and drain time up to 100 RPS. |

---

## Measured Results

> Single laptop, API in-process, local Docker services; not production capacity.
> **Note:** These Docker suites were **not rerun** on later commits (including SSRF DNS pinning and dashboard updates); commit hashes below record when they were measured.

### Chaos Test Suite Results (Measured on commit `dc1bf74`, `2026-10-25`)

Full report in [`docs/CHAOS.md`](docs/CHAOS.md). Environment: `Windows_NT 10.0.26300`, `Node v24.16.0`, `Intel Core i5-8350U (8 cores)`, `16 GB RAM`, chaos worker knobs (`lockDuration=4000ms`, `stalledInterval=2000ms`, `maxStalledCount=3`, `STALE_JOB_THRESHOLD_MS=10000`).

| Scenario | Injected Fault | Assertion | Result | Recovery (s) |
| --- | --- | --- | --- | --- |
| C1 | Worker SIGKILL mid-delivery (receiver slow 3s) | All 20 delivered, 20 docs, 0 dead, receiver saw each id >= 1 | PASS — 20/20 delivered, 5 ids seen >1 (at-least-once), recovery 2848ms | 3 |
| C2 | Redis stopped during ingest | All 20 HTTP 200 < 3000ms, 20 stored `received`, all delivered after restart | PASS — 20/20 HTTP 200 while Redis down; all 20 delivered in 6s post-restart (11s total) | 6 |
| C3 | Redis `FLUSHALL` while events in flight | All 30 delivered, 0 dead, 0 stuck non-terminal | PASS — 30/30 delivered after `FLUSHALL`; 0 duplicate deliveries; 3118ms total | 3 |
| C4 | 100 concurrent requests with same delivery id | 1 doc, 1 not-dedup, 99 dedup, receiver saw 1 request | PASS — 1 unique doc, 1 not-dedup, 99 dedup, receiver saw 1 request | 1 |
| C5 | Downstream 503 for ~3s (< retry window) | All 20 delivered, 0 dead | PASS — 20/20 delivered, 0 dead, attempt distribution `{"3":20}` | 1 |
| C6 | Downstream 503 until all dead, then requeue | All go `dead`; requeue via admin API; all delivered | PASS — 20 dead; requeued 20; 20/20 delivered after recovery | 10 |
| C7 | Fake AI client throws 429-style error | Proposal has `aiUsed=false`, `aiFailureReason=AI_RATE_LIMITED`; baseline exists | PASS — Proposal created with `aiUsed=false`, `aiFailureReason=AI_RATE_LIMITED`; baseline replay covered 1 event | 16 |

### Performance Load Test Results (Measured on commit `f1a215d`, `2026-10-25`)

Full report in [`docs/PERF.md`](docs/PERF.md). Environment: `Windows_NT 10.0.26300`, `Node v24.16.0`, `Intel Core i5-8350U (8 cores)`, `16 GB RAM`.

| Target RPS | Config Duration (s) | Actual Elapsed (s) | Attempted | Accepted | Errors | Achieved RPS | p50 (ms) | p95 (ms) | p99 (ms) | max (ms) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 10 | 30 | 30 | 299 | 299 | 0 | 10 | 11 | 19 | 597 | 744 |
| 25 | 30 | 30 | 749 | 749 | 0 | 25 | 10 | 26 | 173 | 352 |
| 50 | 30 | 30 | 1499 | 1499 | 0 | 50 | 11 | 147 | 424 | 561 |
| 100 | 30 | 30 | 2999 | 2999 | 0 | 99.9 | 17 | 69 | 189 | 492 |
| baseline (~8.33) | 180 | 180 | 1499 | 1499 | 0 | 8.3 | 8 | 13 | 31 | 108 |

- **Baseline rate:** `499.7` events/min (`1,499/1,499` HTTP `200`, `0` errors over `180s`)
- **Total across all stages:** `7,045` attempted, `7,045` accepted, `7,045` delivered, `0` dead
- **Queue drain time after load:** `2,030 ms` (`2s`), max sampled queue depth: `0`

---

## What I Built & Key Decisions

- **Raw-body HMAC verification (`packages/api`):** I mounted `express.raw()` specifically on `/ingest/:sourceSlug` so signatures are checked with `crypto.timingSafeEqual` against the exact incoming byte buffer and timestamp replay window before JSON parsing can alter formatting.
- **Compound unique dedup before returning `200` (`packages/api`, `packages/common`):** I persist incoming events in MongoDB behind a unique `(sourceId, eventId)` index (`E11000` caught and returned as `deduplicated: true`) before responding `200 OK` and queueing, so accepted webhooks are never acknowledged before durable storage.
- **Quarantine instead of `4xx` rejection (`packages/worker`):** Rather than rejecting schema-drifted payloads with HTTP `4xx`—which causes webhook providers to disable integrations—I transition them to `quarantined` with a deterministic `driftFingerprint` (`fingerprint.js`) and structural diff (`diff.js`).
- **MongoDB reconciliation loop (`packages/worker/src/reconcile.js`):** Because Redis queues can be dropped or flushed, I run a periodic reconciler in the worker that discovers unqueued `received`, `requeue_pending`, and stale `processing`/`failed` events in MongoDB and re-enqueues them.
- **Human-approved schema activation with replay (`packages/worker`, `packages/api`):** Neither deterministic baselines nor optional Gemini suggestions auto-activate. Operators inspect value-free diffs, validate the candidate schema in memory against quarantined payloads, and trigger a MongoDB transaction that promotes the new schema and requeues affected events.
- **Connect-time DNS pinning & redirect blocking (`packages/common`, `packages/worker`):** Beyond registration-time checks, I built a single-shot lookup inside an `undici.Agent` (`delivery.js`) that checks resolved IPs against `isBlockedAddress` at TCP connect time and disables automatic 3xx redirects (`redirect: 'manual'`), closing DNS rebinding and redirect SSRF bypasses.

---

## Security Model

- **Raw-Body HMAC & Replay Window:** Signatures are checked over unparsed bytes via `crypto.timingSafeEqual`, and timestamps outside `TIMESTAMP_TOLERANCE_SECONDS` are rejected.
- **Ingest Rate Limiting:** `express-rate-limit` caps bursts per source and client (`INGEST_RATE_LIMIT_MAX`).
- **Downstream SSRF & Redirect Controls:** Blocks private, loopback, link-local, and metadata IP ranges at both source registration and worker connect time (`undici.Agent`), and treats `3xx` redirects as non-retryable failures (`DOWNSTREAM_REDIRECT` / `DOWNSTREAM_BLOCKED`). Loopback is only permitted when `NODE_ENV !== 'production'` or `ALLOW_PRIVATE_DOWNSTREAM=true`.
- **Zero Payload Values in Logs and AI:** Pino log redaction strips `authorization`, `x-gateway-signature`, and `x-hub-signature-256`; SSE notifications and Gemini prompts omit payload values.
- **Admin Bearer Auth:** Admin REST and SSE endpoints require `Authorization: Bearer <ADMIN_API_TOKEN>`, held in memory/`sessionStorage` (never `localStorage`) in the dashboard.

---

## Status and Limitations

> [!WARNING]
> Hookmend is an experimental reference implementation and architectural demonstration. It is **not** certified or intended for production payment handling, financial transactions, or unreviewed production deployments.

### Known Limitations

1. **Single Worker Instance Reconciliation:** Background reconciliation assumes one worker process without distributed locking (`Redlock` or Mongo leases); running multiple workers concurrently can issue duplicate reconciliation sweeps.
2. **In-Memory SSE Hub:** The ChangeStream SSE broadcaster stores subscriber sockets per API process without Redis Pub/Sub fan-out across horizontal API instances.
3. **No SSE Replay Buffer:** Disconnected SSE clients must refetch state on reconnect; missed events are not replayed from Redis.
4. **Static Admin Bearer Token:** Admin endpoints use a shared static bearer token rather than per-user RBAC or JWTs.
5. **Default AI Model Retired:** `.env.example`, `packages/api/src/config.js`, and `packages/worker/src/ai/gemini.js` still default `GEMINI_MODEL` to `gemini-2.0-flash`, which Google shut down on June 1, 2026. Users enabling `ENABLE_AI=true` must set `GEMINI_MODEL` to a current model ID.
6. **Free-Tier Tuning:** Connection pools and rate defaults assume local development or small tiers (such as MongoDB Atlas M0).

### Current Dependency Advisories

From local runs of `npm audit --omit=dev --audit-level=high` and `npm audit`:

- **Production dependencies (`npm audit --omit=dev --audit-level=high` exited with code `0`):** `react-router` / `react-router-dom` (`6.0.0 - 7.17.0`) has `2` moderate advisories (`GHSA-wrjc-x8rr-h8h6` open redirect via backslash, `GHSA-337j-9hxr-rhxg` SSR hydration constructor injection). The dashboard is a static client-side SPA with no SSR hydration; upgrading requires a major jump to `react-router-dom@7`.
- **Development dependencies (`npm audit` exited with code `1`, `9 vulnerabilities (5 moderate, 2 high, 2 critical)` total):** `tinypool <=2.1.1` (`2` critical: `GHSA-5gmw-xhrv-c9v3`, `GHSA-85c8-ppgw-ccpr`), `follow-redirects 1.16.0 - 1.16.1` (`2` high: `GHSA-mrwp-f3q8-3g9p`), `@vitest/mocker <=4.1.11` (moderate), `esbuild <=0.24.2` via `vite`/`vite-node` (moderate), all scoped to Vitest/Vite dev tooling alongside the 2 moderate `react-router` advisories.

---

## Project Structure

```text
.
├── infra/
│   ├── docker-compose.yml       # MongoDB 7 replica set (rs0) & Redis 7
│   └── seed/seed.js             # Idempotent sample sources & schemas
├── packages/
│   ├── api/                     # Express 5 ingest gateway, admin REST API, SSE endpoints
│   ├── common/                  # Constants, DB client, logger, Ajv, diff/fingerprint/replay, SSRF validator
│   ├── dashboard/               # React 18 + Vite 5 + React Router 6 operator SPA
│   ├── simulator/               # Synthetic HMAC webhook sender & mock receiver
│   └── worker/                  # BullMQ event/drift workers, DNS-pinned delivery, reconciler, chaos/load scripts
├── docs/                        # SPEC.md, PROGRESS.md, CHAOS.md, PERF.md
├── package.json                 # npm workspaces root
├── CONTRIBUTING.md
├── LICENSE
└── SECURITY.md
```

---

## Roadmap

Tracked in [`docs/SPEC.md`](docs/SPEC.md):

- [x] Phase 1: Core ingest, raw-body HMAC adapters, MongoDB persistence, unique deduplication.
- [x] Phase 2: BullMQ queues, Ajv validation worker, exponential backoff delivery, dead-letter transitions.
- [x] Phase 3A: Quarantine state machine, structural diffing, baseline & redacted Gemini proposals, in-memory replay, atomic promotion.
- [x] Phase 3B: Shared ChangeStream SSE hub, React dashboard, SSRF URL guards, webhook simulator.
- [x] Phase 4: Chaos test suite (C1–C7), load test benchmarks, GitHub Actions CI.
- [x] Downstream DNS Pinning: Connect-time IP validation via `undici.Agent` custom lookup and 3xx redirect blocking (`D57`).
- [ ] Distributed Leader Election: Redis/Mongo locking for multi-worker reconciliation.
- [ ] Redis Pub/Sub SSE Fan-out: Cross-instance SSE broadcast for horizontal API scaling.
- [ ] Upgrade Dashboard to React Router v7: Resolve remaining moderate dependency advisories.

---

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for local setup, test commands, and the provider adapter contract.

## Security

See [SECURITY.md](SECURITY.md) for vulnerability disclosure and scope boundaries.

## License

[MIT](LICENSE) © 2026 Yuvaraj Murkunde
