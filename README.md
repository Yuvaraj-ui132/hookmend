# Hookmend

A security-hardened and tested, self-healing, replay-safe webhook ingestion and delivery gateway built on Node.js, Express 5, MongoDB 7, and Redis/BullMQ. Hookmend verifies unparsed payloads, deduplicates at-least-once deliveries, prevents SSRF and NoSQL/prototype abuse, recovers lost Redis state automatically, and quarantines unexpected payload drift for PII-redacted schema repair.

[![CI](https://github.com/Yuvaraj-ui132/hookmend/actions/workflows/ci.yml/badge.svg)](https://github.com/Yuvaraj-ui132/hookmend/actions/workflows/ci.yml)
[![Node.js >= 20.19](https://img.shields.io/badge/Node.js-%3E%3D20.19-339933.svg)](package.json)
[![MongoDB 7 Replica Set](https://img.shields.io/badge/MongoDB-7%20rs0-47A248.svg)](infra/docker-compose.yml)
[![Redis 7 / BullMQ](https://img.shields.io/badge/Redis-7%20%2F%20BullMQ-DC382D.svg)](infra/docker-compose.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

<!-- demo: add docs/media/demo.gif here -->

---

## System Architecture & Data Flow

Rather than failing mutated provider payloads with HTTP `4xx` responses (which causes upstream integrations to silently break or pause), Hookmend quarantines drifted events, isolates PII from repair analysis, and replays candidate JSON Schemas before atomic promotion.

```mermaid
flowchart TB
    subgraph External["External Webhook Senders"]
        GH["GitHub Webhooks"]
        HMAC["Generic HMAC & Simulator"]
    end

    subgraph API["Gateway API (@hookmend/api)"]
        ING["POST /ingest/:sourceSlug (rawBody + HMAC + depth/proto guard)"]
        ADM["Admin REST & SSE (/api/*)"]
    end

    subgraph Queues["Redis 7 / BullMQ"]
        Q_EVT["process-event queue"]
        Q_DRIFT["analyze-drift queue"]
    end

    subgraph Workers["Async Workers (@hookmend/worker)"]
        PEW["processEvent (Ajv validate & DNS-pinned delivery)"]
        ADW["analyzeDrift (diff, baseline / redacted Gemini, replay)"]
        REC["reconcileOnce recovery loop"]
    end

    subgraph Storage["MongoDB 7 Replica Set (rs0)"]
        DB[("sources, events, schemas, proposals, audit_log")]
    end

    subgraph Console["Operator Console (@hookmend/dashboard)"]
        SPA["React 18 + Vite 5 + React Router 7"]
    end

    GH -->|"x-hub-signature-256"| ING
    HMAC -->|"x-gateway-signature"| ING
    ING -->|"1. Persist (E11000 dedup)"| DB
    ING -->|"2. Enqueue job"| Q_EVT
    ING -->|"3. HTTP 200"| External

    Q_EVT --> PEW
    PEW -->|"Valid: HTTP POST (no 3xx)"| Target["Downstream Consumer"]
    PEW -->|"Drift: status=quarantined"| DB
    PEW -->|"Enqueue drift"| Q_DRIFT

    Q_DRIFT --> ADW
    ADW -->|"Write pending_review"| DB
    REC -->|"Poll unqueued & stale events"| Q_EVT

    DB -.->|"ChangeStream SSE"| ADM
    ADM <-->|"Review & Approve Transaction"| SPA
```

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for collection indexes, state transitions, and sequence diagrams, and [docs/SPEC.md](docs/SPEC.md) for the full technical specification (`D1`–`D57`).

---

## Core Reliability & Security Guarantees

- **Raw-Buffer HMAC Verification & Replay Guard:** Computes constant-time `crypto.timingSafeEqual` `HMAC-SHA256` signatures directly over unparsed `express.raw()` buffers before JSON parsing (`github` via `x-hub-signature-256`; `generic-hmac` via `x-gateway-signature` over `${timestamp}.${deliveryId}.${rawBody}` using exact wire bytes, `x-gateway-delivery-id` matching `/^[A-Za-z0-9_-]{8,128}$/`, and `±300s` `x-gateway-timestamp` replay checks). No legacy `${timestamp}.${rawBody}` fallback is accepted.

### Generic HMAC Signature Contract

Senders using `generic-hmac` must send `x-gateway-timestamp` (epoch ms string), `x-gateway-delivery-id` (matching `/^[A-Za-z0-9_-]{8,128}$/`), and `x-gateway-signature: sha256=<64 lowercase hex>` computed over `${timestamp}.${deliveryId}.${rawBody}` using standard libraries only (synthetic values shown):

```js
// Node.js (node:crypto)
import { createHmac } from 'node:crypto';
const sig = 'sha256=' + createHmac('sha256', secret)
  .update(Buffer.concat([Buffer.from(`${timestamp}.${deliveryId}.`), rawBodyBytes]))
  .digest('hex');
```

```python
# Python (stdlib hmac, hashlib)
import hashlib, hmac
payload = f"{timestamp}.{delivery_id}.".encode("utf-8") + raw_body_bytes
sig = "sha256=" + hmac.new(secret.encode("utf-8"), payload, hashlib.sha256).hexdigest()
```

```java
// Java (javax.crypto.Mac)
Mac mac = Mac.getInstance("HmacSHA256");
mac.init(new SecretKeySpec(secret.getBytes(StandardCharsets.UTF_8), "HmacSHA256"));
mac.update((timestamp + "." + deliveryId + ".").getBytes(StandardCharsets.UTF_8));
byte[] digest = mac.doFinal(rawBodyBytes);
String sig = "sha256=" + HexFormat.of().formatHex(digest);
```
- **MongoDB-First Deduplication & Reconciliation Recovery:** Persists incoming events behind a unique `{ sourceId, eventId }` index (`E11000` returns `HTTP 200 { deduplicated: true }`) prior to queue dispatch, while [`reconcileOnce`](packages/worker/src/reconcile.js) automatically sweeps unqueued `received`, `requeue_pending`, and stale `processing`/`failed` events after Redis outages or flushes.
- **BullMQ Retries & Dead-Letter Quarantine:** Executes up to `PROCESS_EVENT_ATTEMPTS` (`5`) exponential backoff deliveries (`computeBackoff`), moving exhausted deliveries or blocked targets to `dead` with configurable TTL retention (`EVENT_TTL_DAYS`), while schema mismatches move to `quarantined` without dropping events.
- **Connect-Time DNS-Pinned SSRF & Redirect Controls:** [`validateDownstreamUrl`](packages/common/src/downstreamUrl.js) rejects non-HTTP(S) protocols, embedded credentials, metadata hostnames, and link-local/private IPs; [`deliverEvent`](packages/worker/src/delivery.js) performs single-shot DNS pinning inside `undici.Agent` and disables redirects (`redirect: 'manual'`, rejecting `3xx` as `DOWNSTREAM_REDIRECT`).
- **Optional Outgoing Consumer Signing (Global or Per-Source):** Setting `OUTGOING_SIGNING_SECRET` signs downstream `POST` deliveries with `x-hookmend-timestamp` and `x-hookmend-signature: sha256=<hex>` over `${timestamp}.${eventId}.${rawJsonBody}` using the exact `x-hookmend-event-id` header for consumer idempotency and anti-replay binding. For multi-merchant isolation, set `OUTGOING_SECRETS_KEY` (32 bytes base64) and pass `generateOutgoingSecret: true` to `POST /api/sources` or rotate via `POST /api/sources/:slug/outgoing-secret/rotate`; secrets are encrypted at rest with AES-256-GCM, returned once, and rotated immediately without an overlap window. Sources without their own secret continue using the global `OUTGOING_SIGNING_SECRET`. See [docs/OUTGOING-SECRETS.md](docs/OUTGOING-SECRETS.md).
- **NoSQL, ReDoS, Prototype & Slowloris Hardening:** Rejects operator/bracketed query keys (`?status[$ne]=...` -> `400 INVALID_QUERY`), validates body filter strings, escapes `$regex` search metacharacters (`200`-char cap), clamps pagination limits to `1..100`, strips `__proto__` keys with a `20`-level JSON nesting limit (`400 INVALID_PAYLOAD`), evaluates JSON Schema `pattern` and `patternProperties` in linear time via `re2js` ([`createAjv`](packages/common/src/ajv.js)), disables `x-powered-by`, enforces global `secureHeaders`, and sets `headersTimeout = 15000ms` / `requestTimeout = 30000ms`.
  - *Schema regex limitation:* Because schemas use linear-time `re2js` without falling back to `RegExp`, unsupported features (lookaheads `(?=...)`/`(?!...)`, lookbehinds, backreferences `\1`/`\k<name>`) are rejected with `400 INVALID_SCHEMA` at schema creation/edit time and in AI proposal containment.
- **PII-Redacted Schema-Drift Proposals:** Structural diffs (`diff.js`), deterministic baselines (`baseline.js`), and optional Gemini proposals (`redactSchema` recursively strips enums, descriptions, examples, defaults, and non-structural keys including inside object-valued `additionalProperties`, sending only structural diff paths and schema **field names**—never payload values—to AI when `ENABLE_AI=true`) evaluate against up to `1,000` quarantined events (`replayEvents`) before transactional human activation. Quarantined events (with their payloads) are kept in MongoDB without TTL expiry until handled.

---

## Quickstart (Local Development & Test Suite)

### Prerequisites

- **Node.js `>= 20.19.0`** and **npm `>= 10`**
- **Docker Engine & Docker Compose** (required for local MongoDB 7 replica set `rs0` + Redis 7)

### 1. Install, Start Backing Services & Seed

```bash
git clone https://github.com/Yuvaraj-ui132/hookmend.git
cd hookmend
npm ci
cp .env.example .env

# Start MongoDB 7 (rs0 replica set) and Redis 7
docker compose -f infra/docker-compose.yml up -d

# Seed initial sources (sim-payments, github-main) and v1 schemas
npm run seed
```

> Enable `ENABLE_SIMULATOR_API=true` in `.env` if you want to trigger synthetic payment webhooks from the **Guided Demo** (`/demo`) or **Simulator** (`/simulator`) UI. See [`docs/CONFIG.md`](docs/CONFIG.md) and [`.env.example`](.env.example) for all environment variables.

### 2. Start Local Services

Run the API, worker, dashboard, and (optionally) the mock downstream receiver:

```bash
# Terminal 1: Gateway API + Admin REST + SSE (port 3000)
node --env-file=.env packages/api/src/main.js

# Terminal 2: BullMQ delivery worker, drift analyzer & reconciler
node --env-file=.env packages/worker/src/main.js

# Terminal 3: React 18 operator console (port 5173)
npm run dev --workspace=packages/dashboard

# Terminal 4 (optional): Local mock downstream webhook receiver (port 4001)
node packages/simulator/src/receiver.js
```

Open [http://localhost:5173](http://localhost:5173) and sign in with `ADMIN_API_TOKEN` from `.env` (no code default — startup fails if unset; `.env.example` sets `NODE_ENV=development` and `ADMIN_API_TOKEN=change-me` for local dev).

### 3. Verify Test Suite, Build & Audit Gate

```bash
# Run all 472 unit, integration, and dashboard tests across 36 files
npm test

# Build the production React dashboard bundle
npm run build:dashboard

# Verify zero high/critical production dependency vulnerabilities
npm audit --omit=dev --audit-level=high
```

Docker-backed phased integration (`npm run exit-test:phase1`..`phase4`), chaos fault-injection (`npm run chaos`, documented in [`docs/CHAOS.md`](docs/CHAOS.md)), and staged load benchmarks (`npm run load-test`, documented in [`docs/PERF.md`](docs/PERF.md)) can also be run locally once Docker services are up.

---

## API Surface & Operator Console

### Core Endpoints

| Endpoint | Auth | Purpose |
| --- | --- | --- |
| `GET /health` | Public | Cached (`HEALTH_CACHE_MS=2000ms`) MongoDB, Redis, SSE status, and service version probe. |
| `POST /ingest/:sourceSlug` | Adapter HMAC | Raw-body HMAC verification, depth/prototype sanitization, Mongo dedup insert, BullMQ enqueue. |
| `GET /api/sources`, `POST`, `PATCH`, `DELETE` | Bearer Admin | Manage webhook sources with URL SSRF checks (secrets never exposed). |
| `GET /api/events`, `GET /api/events/:id`, `GET /api/events/:id/raw-hash`, `POST /api/events/:id/requeue` | Bearer Admin | Filterable/escaped-search event metadata (`payload` and `headers` omitted), integrity hashes, and manual dead/failed requeue. |
| `GET /api/quarantine` | Bearer Admin | Aggregate quarantined events grouped by canonical `driftFingerprint` (metadata only, no payload samples). |
| `GET /api/proposals`, `GET /:id`, `PATCH /:id`, `POST /:id/approve`, `POST /:id/reject`, `POST /reanalyze` | Bearer Admin | Inspect value-free diffs, edit candidate schemas, replay quarantined events, approve/reject repairs. |
| `GET /api/schemas`, `POST /api/schemas`, `GET /api/sse`, `GET /api/stats`, `GET /api/audit`, `POST /api/simulate` | Bearer Admin | Schema contract inspection, live ChangeStream SSE stream, aggregated stats, audit trail, simulator dispatch. |

### Operator Console (`/demo`)

Built with React 18, Vite 5, and React Router 7 across 9 views (`Overview`, `Live Feed`, `Status`, `Quarantine`, `Proposals`, `Sources`, `Schemas`, `Simulator`, and `Guided Demo`):

- **Dummy Money Transfer Demo & Repair Inspector (`/demo`):** A split-screen interactive walkthrough dispatching synthetic `sim-payments` webhook presets (`none`, `add_currency`, `amount_string`, `remove_utr`, `all`) on the left while live-inspecting quarantined drift diffs, redacted Gemini AI / deterministic repair rationale, replay pass/fail counts, and one-click transactional approval + redelivery on the right.
- Raw webhook `payload` values, `headers`, and signing secrets are excluded from `/api/events`, `/api/events/:id`, `/api/quarantine`, logs, SSE streams, and dashboard views (`zeroPayloadRedaction.test.jsx`). Quarantined events (with payloads) remain stored in MongoDB until handled, and when `ENABLE_AI=true`, only structural schema **field names** and diff paths—never payload values—are sent to Gemini.

---

## Run as a Service

Run the released single-container image (API + BullMQ worker, no dashboard) against a MongoDB 7 replica set (`rs0`) and Redis 7. For the full integration contract, generic-HMAC signing, schema behavior, SSRF rules, and a verified Compose example, see [docs/INTEGRATION.md](docs/INTEGRATION.md).

```bash
docker run -d --name hookmend \
  -p 127.0.0.1:3000:3000 \
  -e NODE_ENV=production \
  -e PORT=3000 \
  -e MONGODB_URI \
  -e REDIS_URL \
  -e ADMIN_API_TOKEN \
  -e OUTGOING_SIGNING_SECRET \
  -e RAYSPAY_INGEST_SECRET \
  ghcr.io/yuvaraj-ui132/hookmend:vX.Y.Z
```

Required environment variable names (no values shown): `MONGODB_URI`, `REDIS_URL`, `ADMIN_API_TOKEN` (`>= 24` chars, not `change-me` in production), plus one env var per source matching `source.secretEnvVar` (for example `RAYSPAY_INGEST_SECRET`). Optional but commonly used: `OUTGOING_SIGNING_SECRET`, `ALLOW_PRIVATE_DOWNSTREAM`, `MONGO_MAX_POOL_SIZE`, `PORT`.

## Cloud Deployment (`512 MB` Single-Container)

Hookmend includes a unified single-process cloud entrypoint ([`start-cloud.js`](start-cloud.js)) that launches `@hookmend/api` and `@hookmend/worker` together in one Node.js container while sharing the MongoDB client pool and handling coordinated `SIGTERM`/`SIGINT` shutdown:

- **Entrypoint:** `npm run start:cloud` (`node start-cloud.js`)
- **Container & Blueprint:** Multi-stage non-root [`Dockerfile`](Dockerfile) (`node:20-alpine`, `CMD ["node", "start-cloud.js"]`) and [`render.yaml`](render.yaml) (`plan: free`, `healthCheckPath: /health`)
- **Fail-Closed Production Settings (`NODE_ENV` unset, `production`, or anything other than `development`/`test`):**
  - `ADMIN_API_TOKEN`: required in all modes (no default); must be `>= 24` random characters and not `change-me` in production
  - Source webhook secrets (`process.env[source.secretEnvVar]`): `change-me` is treated as unconfigured (`500`) in production
  - `MONGODB_URI` & `REDIS_URL`: required (e.g., MongoDB Atlas M0 + Redis Cloud/Upstash)
  - `MONGO_MAX_POOL_SIZE=5`: caps MongoDB driver sockets per container for `512 MB` RAM safety
  - `ADMIN_RATE_LIMIT_MAX=120` & `INGEST_IP_RATE_LIMIT_MAX`: IP-scoped rate limits (`IPv6 /64`-grouped) protecting `/api/*` and `/ingest/:sourceSlug`
  - `TRUST_PROXY_HOPS`: defaults to `0` (`X-Forwarded-For` ignored); any deployment behind a reverse proxy (including `render.yaml`, where it is set to `1`) **must** set this to the hop count so client IPs resolve accurately without allowing spoofing
  - `OUTGOING_SIGNING_SECRET`: enables outbound `x-hookmend-signature` HMAC headers on downstream deliveries

---

## Security, Contributing & License

- **Security Policy & Vulnerability Disclosure:** See [SECURITY.md](SECURITY.md)
- **Contributing & Adapter Contract:** See [CONTRIBUTING.md](CONTRIBUTING.md)
- **Architecture Deep Dive:** See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- **License:** [MIT](LICENSE) © 2026 Yuvaraj Murkunde

> [!NOTE]
> Hookmend is an experimental open-source reference webhook gateway. It is **not** PCI-DSS certified or intended for handling real production payment credentials without independent security review.
