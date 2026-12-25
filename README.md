<a id="readme-top"></a>

<!-- PROJECT SHIELDS -->
<div align="center">

[![CI][ci-shield]][ci-url]
[![Node.js >= 20.19][node-shield]][node-url]
[![MongoDB 7 rs0][mongo-shield]][mongo-url]
[![Redis 7 / BullMQ][redis-shield]][redis-url]
[![Tag v2.1.2][release-shield]][release-url]
[![MIT License][license-shield]][license-url]

</div>

<!-- PROJECT HEADER -->
<br />
<div align="center">
  <h1 align="center">Hookmend</h1>

  <p align="center">
    Replay-safe, self-healing webhook ingestion and delivery gateway with raw-byte HMAC verification, zero-downtime secret rotation, AES-256-GCM per-source outgoing secrets, DNS-pinned SSRF protection, and PII-redacted schema drift repair.
    <br />
    <a href="docs/ARCHITECTURE.md"><strong>Explore the docs »</strong></a>
    <br />
    <br />
    <a href="#verified-engineering-highlights">Highlights</a>
    &middot;
    <a href="#system-architecture--data-flow">Architecture</a>
    &middot;
    <a href="https://github.com/Yuvaraj-ui132/hookmend/issues/new">Report Bug</a>
    &middot;
    <a href="https://github.com/Yuvaraj-ui132/hookmend/issues/new">Request Feature</a>
  </p>
</div>

<!-- DEMO_GIF_PLACEHOLDER -->

> [!NOTE]
> Hookmend is an open-source portfolio/test-mode webhook gateway and is **not** audited or certified for real payment card data.

## Verified Engineering Highlights

| Capability | Verified Guarantee (`v2.1.2` · prior `master` CI run [`51722751665`](https://github.com/Yuvaraj-ui132/hookmend/actions/runs/51722751665) for `v2.1.1`) |
| --- | --- |
| **Authenticated Delivery-ID HMAC** (`v2.0.0`) | Signs `${timestamp}.${deliveryId}.${rawBody}` over exact wire bytes with `/^[A-Za-z0-9_-]{8,128}$/` ID validation; blocks replay with a mutated delivery ID (`D58`). |
| **Zero-Downtime Secret Rotation** (`v2.1.0`) | 1–168 h overlap window (`ROTATION_MAX_HOURS`), constant-time single-exit evaluation across all candidates, throttled `previousSecretLastUsedAt`, and emergency revoke (`D59`). |
| **AES-256-GCM Outgoing Secrets** (`v2.1.1`) | Fail-closed startup, fresh 12-byte IV per encrypt, canonical base64 32-byte key check, and non-retryable `OUTGOING_SECRET_DECRYPT_FAILED` dead-lettering on attempt 1 ([`docs/OUTGOING-SECRETS.md`](docs/OUTGOING-SECRETS.md)). |
| **Zero Env-Var Name Leaks & Reserved Names** (`v2.1.1`–`v2.1.2`) | Shared MongoDB `SOURCE_PUBLIC_PROJECTION` + `serializeSource` + Pino redaction (`outgoingSecret`, `outgoingSecretEnc`) + reserved platform env-var validation & `_SECRET` suffix (`D60`); generic `500` errors on ingest/simulate; Sources UI omits env var names. |
| **Drift Repair & Chaos Recovery** | Value-free drift quarantine & PII-redacted proposals; **40 test files (536 tests)**, Phase 1–4 exit tests, **Chaos C1** (worker kill), **C2** (Redis restart), **C4** (100× burst → 1 doc, 99 dedup), **CodeQL**, and **0** high/critical prod audit vulnerabilities. |

**Ecosystem:** Part of the Rayspay multi-repo suite — [`Yuvaraj-ui132/Rays`](https://github.com/Yuvaraj-ui132/Rays) continuously runs cross-repo webhook integration tests against Hookmend `v2.1.1` pinned by peeled commit SHA (`a2dc64e`) in CI.

<!-- TABLE OF CONTENTS -->
<details>
  <summary>Table of Contents</summary>
  <ol>
    <li><a href="#verified-engineering-highlights">Verified Engineering Highlights</a></li>
    <li>
      <a href="#about-the-project">About The Project</a>
      <ul>
        <li><a href="#system-architecture--data-flow">System Architecture &amp; Data Flow</a></li>
        <li><a href="#core-reliability--security-guarantees">Core Reliability &amp; Security Guarantees</a></li>
        <li><a href="#built-with">Built With</a></li>
      </ul>
    </li>
    <li>
      <a href="#getting-started">Getting Started</a>
      <ul>
        <li><a href="#prerequisites">Prerequisites</a></li>
        <li><a href="#installation">Installation</a></li>
        <li><a href="#run-as-a-service">Run as a Service</a></li>
        <li><a href="#cloud-deployment-512-mb-single-container">Cloud Deployment</a></li>
      </ul>
    </li>
    <li>
      <a href="#usage--verification">Usage &amp; Verification</a>
      <ul>
        <li><a href="#generic-hmac-signature-contract">Generic HMAC Signature Contract</a></li>
        <li><a href="#api-surface--operator-console">API Surface &amp; Operator Console</a></li>
      </ul>
    </li>
    <li><a href="#roadmap">Roadmap</a></li>
    <li><a href="#contributing">Contributing</a></li>
    <li><a href="#security">Security</a></li>
    <li><a href="#license">License</a></li>
    <li><a href="#contact">Contact</a></li>
  </ol>
</details>

<!-- ABOUT THE PROJECT -->
## About The Project

Rather than failing mutated provider payloads with HTTP `4xx` responses (which causes upstream integrations to silently break or pause), **Hookmend** quarantines drifted events, isolates PII from repair analysis, and replays candidate JSON Schemas before atomic promotion. Built on Node.js `>= 20.19`, Express 5, MongoDB 7 (`rs0`), Redis 7 / BullMQ, and a React 18 + Vite `8.4.5` operator console.

### System Architecture & Data Flow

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
        SPA["React 18 + Vite 8.4.5 + React Router 7"]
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

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for collection indexes, state transitions, and sequence diagrams, and [docs/SPEC.md](docs/SPEC.md) for the full technical specification (`D1`–`D60`).

### Core Reliability & Security Guarantees

- **Raw-Buffer HMAC Verification & Replay Guard:** Computes constant-time `crypto.timingSafeEqual` `HMAC-SHA256` signatures directly over unparsed `express.raw()` buffers before JSON parsing (`github` via `x-hub-signature-256`; `generic-hmac` via `x-gateway-signature` over `${timestamp}.${deliveryId}.${rawBody}` using exact wire bytes, `x-gateway-delivery-id` matching `/^[A-Za-z0-9_-]{8,128}$/`, and `±300s` `x-gateway-timestamp` replay checks). No legacy `${timestamp}.${rawBody}` fallback is accepted (`v2.0.0` breaking change).
- **Zero-Downtime Secret Rotation (`v2.1.0`):** Supports an overlap window (1–168 hours, capped by `ROTATION_MAX_HOURS`) for both `github` and `generic-hmac` ingest secrets via `POST /api/sources/:id/rotation` and immediate emergency revocation via `POST /api/sources/:id/rotation/end`. Every candidate HMAC is evaluated in constant time with no early exit; `previousSecretLastUsedAt` updates are throttled to once per 60 s per source.
- **MongoDB-First Deduplication & Reconciliation Recovery:** Persists incoming events behind a unique `{ sourceId, eventId }` index (`E11000` returns `HTTP 200 { deduplicated: true }`) prior to queue dispatch, while [`reconcileOnce`](packages/worker/src/reconcile.js) automatically sweeps unqueued `received`, `requeue_pending`, and stale `processing`/`failed` events after Redis outages or flushes.
- **BullMQ Retries & Dead-Letter Quarantine:** Executes up to `PROCESS_EVENT_ATTEMPTS` (`5`) exponential backoff deliveries (`computeBackoff`), moving exhausted deliveries or blocked targets to `dead` with configurable TTL retention (`EVENT_TTL_DAYS`), while schema mismatches move to `quarantined` without dropping events.
- **Connect-Time DNS-Pinned SSRF & Redirect Controls:** [`validateDownstreamUrl`](packages/common/src/downstreamUrl.js) rejects non-HTTP(S) protocols, embedded credentials, metadata hostnames, and link-local/private IPs; [`deliverEvent`](packages/worker/src/delivery.js) performs single-shot DNS pinning inside `undici.Agent` and disables redirects (`redirect: 'manual'`, rejecting `3xx` as `DOWNSTREAM_REDIRECT`).
- **Optional Outgoing Consumer Signing (Global or Per-Source, `v2.0.0`):** Setting `OUTGOING_SIGNING_SECRET` signs downstream `POST` deliveries with `x-hookmend-timestamp` and `x-hookmend-signature: sha256=<hex>` over `${timestamp}.${eventId}.${rawJsonBody}` using `x-hookmend-event-id` for idempotency and anti-replay binding. For multi-merchant isolation, set `OUTGOING_SECRETS_KEY` (32 bytes base64) and pass `generateOutgoingSecret: true` to `POST /api/sources` or rotate via `POST /api/sources/:slug/outgoing-secret/rotate`; secrets are encrypted at rest with AES-256-GCM, returned once, and rotated immediately without an overlap window. Sources without their own secret continue using the global `OUTGOING_SIGNING_SECRET`. See [docs/OUTGOING-SECRETS.md](docs/OUTGOING-SECRETS.md).
- **NoSQL, ReDoS, Prototype & Slowloris Hardening:** Rejects operator/bracketed query keys (`?status[$ne]=...` -> `400 INVALID_QUERY`), escapes `$regex` search metacharacters (`200`-char cap), clamps pagination limits to `1..100`, strips `__proto__` keys with a `20`-level JSON nesting limit (`400 INVALID_PAYLOAD`), evaluates JSON Schema `pattern` and `patternProperties` in linear time via `re2js` ([`createAjv`](packages/common/src/ajv.js)), disables `x-powered-by`, enforces global `secureHeaders`, and sets `headersTimeout = 15000ms` / `requestTimeout = 30000ms`.
  - *Schema regex limitation:* Unsupported features (lookaheads `(?=...)`/`(?!...)`, lookbehinds, backreferences `\1`/`\k<name>`) are rejected with `400 INVALID_SCHEMA` at schema creation/edit time and in AI proposal containment.
- **PII-Redacted Schema-Drift Proposals:** Structural diffs (`diff.js`), deterministic baselines (`baseline.js`), and optional Gemini proposals (`redactSchema` strips enums, descriptions, examples, defaults, and non-structural keys, sending only diff paths and schema **field names**—never payload values—when `ENABLE_AI=true`) evaluate against up to `1,000` quarantined events (`replayEvents`) before transactional human activation.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

### Built With

[![Node.js][node-shield]][node-url] [![Express][express-shield]][express-url] [![MongoDB][mongo-shield]][mongo-url] [![Redis][redis-shield]][redis-url] [![React][react-shield]][react-url] [![Vite][vite-shield]][vite-url] [![Docker][docker-shield]][docker-url]

<p align="right">(<a href="#readme-top">back to top</a>)</p>

<!-- GETTING STARTED -->
## Getting Started

### Prerequisites

* **Node.js `>= 20.19.0`** and **npm `>= 10`**
* **Docker Engine & Docker Compose** (required for local MongoDB 7 replica set `rs0` + Redis 7)

### Installation

1. Clone, install dependencies, start MongoDB 7 (`rs0`) + Redis 7, and seed initial sources (`sim-payments`, `github-main`):
   ```sh
   git clone https://github.com/Yuvaraj-ui132/hookmend.git
   cd hookmend
   npm ci
   cp .env.example .env
   docker compose -f infra/docker-compose.yml up -d
   npm run seed
   ```
   > Enable `ENABLE_SIMULATOR_API=true` in `.env` to trigger synthetic payment webhooks from `/demo` or `/simulator`. See [`docs/CONFIG.md`](docs/CONFIG.md) and [`.env.example`](.env.example).

2. Start local services:
   ```sh
   # Terminal 1: Gateway API + Admin REST + SSE (port 3000)
   node --env-file=.env packages/api/src/main.js

   # Terminal 2: BullMQ delivery worker, drift analyzer & reconciler
   node --env-file=.env packages/worker/src/main.js

   # Terminal 3: React 18 operator console (port 5173)
   npm run dev --workspace=packages/dashboard

   # Terminal 4 (optional): Local mock downstream webhook receiver (port 4001)
   node packages/simulator/src/receiver.js
   ```
   Open `http://localhost:5173` and sign in with `ADMIN_API_TOKEN` from `.env` (no code default — startup fails if unset; `.env.example` sets `NODE_ENV=development` and `ADMIN_API_TOKEN=change-me` for local dev).

### Run as a Service

Run the released single-container image (API + BullMQ worker, no dashboard) against MongoDB 7 (`rs0`) and Redis 7. Full integration contract: [docs/INTEGRATION.md](docs/INTEGRATION.md).

```sh
docker run -d --name hookmend \
  -p 127.0.0.1:3000:3000 \
  -e NODE_ENV=production \
  -e PORT=3000 \
  -e MONGODB_URI \
  -e REDIS_URL \
  -e ADMIN_API_TOKEN \
  -e OUTGOING_SIGNING_SECRET \
  -e OUTGOING_SECRETS_KEY \
  -e RAYSPAY_INGEST_SECRET \
  ghcr.io/yuvaraj-ui132/hookmend:vX.Y.Z
```

### Cloud Deployment (`512 MB` Single-Container)

Single-process entrypoint ([`start-cloud.js`](start-cloud.js)) launches `@hookmend/api` and `@hookmend/worker` together in one Node.js container sharing the MongoDB pool with coordinated `SIGTERM`/`SIGINT` shutdown:

- **Entrypoint:** `npm run start:cloud` (`node start-cloud.js`)
- **Container & Blueprint:** Multi-stage non-root [`Dockerfile`](Dockerfile) (`node:20-alpine`) and [`render.yaml`](render.yaml) (`plan: free`, `healthCheckPath: /health`)
- **Fail-Closed Production Settings:** `ADMIN_API_TOKEN` (`>= 24` random chars, not `change-me`), per-source secrets (`change-me` rejected with `500`), `MONGODB_URI`, `REDIS_URL`, `MONGO_MAX_POOL_SIZE=5`, `ADMIN_RATE_LIMIT_MAX=120`, `INGEST_IP_RATE_LIMIT_MAX`, `TRUST_PROXY_HOPS` (`0` default; `1` behind Render), `OUTGOING_SIGNING_SECRET`, and optional `OUTGOING_SECRETS_KEY` (32 bytes base64).

<p align="right">(<a href="#readme-top">back to top</a>)</p>

<!-- USAGE & VERIFICATION -->
## Usage & Verification

### Verified Test Suite, Build & Audit Gate

Latest green `master` CI run for `v2.1.1` (`a2dc64e`, run `51722751665`): **`521/521` tests passed across `39` files (0 skipped)**, Phase 1–4 exit tests, **Chaos C1/C2/C4**, **CodeQL** (`51722751638`), secret-pattern audit, and `npm audit --omit=dev` (**0** high/critical vulnerabilities). Current `v2.1.2` test suite: **`536` tests across `40` files** (local run without Redis: `532 passed | 4 skipped`).

```sh
# Run all 536 unit, integration, and dashboard tests across 40 files
npm test

# Build the production React dashboard bundle (Vite 8.4.5)
npm run build:dashboard

# Verify zero high/critical production dependency vulnerabilities
npm audit --omit=dev --audit-level=high
```

Docker-backed phased integration (`npm run exit-test:phase1`..`phase4`), chaos fault-injection (`npm run chaos`, documented in [`docs/CHAOS.md`](docs/CHAOS.md)), and staged load benchmarks (`npm run load-test`, documented in [`docs/PERF.md`](docs/PERF.md)) can also be run locally once Docker services are up.

### Secret Rotation Procedure (Zero-Downtime)

1. Store the current ingest secret under a separate previous environment variable (`>= 32` bytes) on the server.
2. Replace the active secret environment variable with a newly generated `>= 32`-byte secret and restart the API process (required because secrets are read from `process.env`).
3. Start the overlap window via `POST /api/sources/:id/rotation` with `{ "previousSecretEnvVar": "<PREV_VAR>", "validForHours": 24 }` (integer `1..168`, capped by `ROTATION_MAX_HOURS`).
4. Monitor the **Sources** page badge (`Rotation active until ...`) until `previous secret last used` stops advancing as senders migrate.
5. Let the window expire or click **End rotation** (`POST /api/sources/:id/rotation/end`) to revoke the previous secret immediately, then remove it from your environment.

### Generic HMAC Signature Contract

Senders using `generic-hmac` must send `x-gateway-timestamp` (epoch ms string), `x-gateway-delivery-id` (matching `/^[A-Za-z0-9_-]{8,128}$/`), and `x-gateway-signature: sha256=<64 lowercase hex>` computed over `${timestamp}.${deliveryId}.${rawBody}`:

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

### API Surface & Operator Console

| Endpoint | Auth | Purpose |
| --- | --- | --- |
| `GET /health` | Public | Cached (`HEALTH_CACHE_MS=2000ms`) MongoDB, Redis, SSE status, and service version probe. |
| `POST /ingest/:sourceSlug` | Adapter HMAC | Raw-body HMAC verification, depth/prototype sanitization, Mongo dedup insert, BullMQ enqueue. |
| `GET /api/sources`, `POST`, `PATCH`, `DELETE`, `POST /:slug/outgoing-secret/rotate` | Bearer Admin | Manage webhook sources with URL SSRF checks and optional per-source AES-256-GCM outgoing secrets (secrets returned once, never exposed on `GET`). |
| `GET /api/events`, `GET /api/events/:id`, `GET /api/events/:id/raw-hash`, `POST /api/events/:id/requeue` | Bearer Admin | Filterable/escaped-search event metadata (`payload` and `headers` omitted), integrity hashes, and manual dead/failed requeue. |
| `GET /api/quarantine` | Bearer Admin | Aggregate quarantined events grouped by canonical `driftFingerprint` (metadata only, no payload samples). |
| `GET /api/proposals`, `GET /:id`, `PATCH /:id`, `POST /:id/approve`, `POST /:id/reject`, `POST /reanalyze` | Bearer Admin | Inspect value-free diffs, edit candidate schemas, replay quarantined events, approve/reject repairs. |
| `GET /api/schemas`, `POST /api/schemas`, `GET /api/sse`, `GET /api/stats`, `GET /api/audit`, `POST /api/simulate` | Bearer Admin | Schema contract inspection, live ChangeStream SSE stream, aggregated stats, audit trail, simulator dispatch. |

**Operator Console (`/demo`):** Built with React 18, Vite `8.4.5`, and React Router 7 across 9 views (`Overview`, `Live Feed`, `Status`, `Quarantine`, `Proposals`, `Sources`, `Schemas`, `Simulator`, and `Guided Demo`). Raw webhook `payload` values, `headers`, and signing secrets are excluded from `/api/events`, `/api/events/:id`, `/api/quarantine`, logs, SSE streams, and dashboard views (`zeroPayloadRedaction.test.jsx`).

<p align="right">(<a href="#readme-top">back to top</a>)</p>

<!-- ROADMAP -->
## Roadmap

- [x] Raw-buffer HMAC verification, replay guard, MongoDB-first dedup, and Redis recovery loop
- [x] DNS-pinned SSRF guard (`undici.Agent`) and `redirect: 'manual'` enforcement
- [x] Linear-time `re2js` schema regex validation & PII-redacted drift repair proposals
- [x] Phased chaos (`docs/CHAOS.md`) and load benchmark (`docs/PERF.md`) suites
- [x] Optional per-source AES-256-GCM outgoing signing secrets (`v2.0.0`, hardened in `v2.1.1`, [docs/OUTGOING-SECRETS.md](docs/OUTGOING-SECRETS.md))
- [x] Zero-downtime ingest secret rotation with overlap window (`v2.1.0`, `D59`) and env-var name leak closure (`v2.1.1`)
- [x] Publish GitHub Release notes for tag `v2.1.1` ([release `v2.1.1`](https://github.com/Yuvaraj-ui132/hookmend/releases/tag/v2.1.1))
- [x] Add [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) (Contributor Covenant v2.1)
- [x] Triage open Dependabot PRs (`#48` minor/patch group green & ready; `#41` `pino@10` green major; `#35`–`#39` `release.yml` action majors green, verify on next tag; `#43` `undici@8` blocked on Node 20 — requires `node >= 22.19`)
- [ ] Record live walkthrough GIF ([docs/media/RECORDING.md](docs/media/RECORDING.md)) into `<!-- DEMO_GIF_PLACEHOLDER -->`

<p align="right">(<a href="#readme-top">back to top</a>)</p>

<!-- CONTRIBUTING -->
## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for the adapter contract and PR guidelines.

## Security

See [SECURITY.md](SECURITY.md) for the security policy and vulnerability disclosure instructions.

## License

Distributed under the MIT License. See [LICENSE](LICENSE) © 2026 Yuvaraj Murkunde.

## Contact

Yuvaraj Murkunde · [GitHub][github-profile] · [yuvarajbmbm@gmail.com](mailto:yuvarajbmbm@gmail.com)

Project Link: [https://github.com/Yuvaraj-ui132/hookmend](https://github.com/Yuvaraj-ui132/hookmend)

<p align="right">(<a href="#readme-top">back to top</a>)</p>

<!-- MARKDOWN LINKS & IMAGES -->
[ci-shield]: https://github.com/Yuvaraj-ui132/hookmend/actions/workflows/ci.yml/badge.svg
[ci-url]: https://github.com/Yuvaraj-ui132/hookmend/actions/workflows/ci.yml
[node-shield]: https://img.shields.io/badge/Node.js-%3E%3D20.19-339933?style=flat-square&logo=nodedotjs&logoColor=white
[node-url]: package.json
[mongo-shield]: https://img.shields.io/badge/MongoDB-7%20rs0-47A248?style=flat-square&logo=mongodb&logoColor=white
[mongo-url]: infra/docker-compose.yml
[redis-shield]: https://img.shields.io/badge/Redis-7%20%2F%20BullMQ-DC382D?style=flat-square&logo=redis&logoColor=white
[redis-url]: infra/docker-compose.yml
[release-shield]: https://img.shields.io/badge/tag-v2.1.2-7c3aed?style=flat-square
[release-url]: https://github.com/Yuvaraj-ui132/hookmend/releases
[license-shield]: https://img.shields.io/badge/License-MIT-yellow?style=flat-square
[license-url]: LICENSE
[github-profile]: https://github.com/Yuvaraj-ui132
[express-shield]: https://img.shields.io/badge/Express-5-000000?style=flat-square&logo=express&logoColor=white
[express-url]: https://expressjs.com/
[react-shield]: https://img.shields.io/badge/React-18-20232A?style=flat-square&logo=react&logoColor=61DAFB
[react-url]: https://react.dev/
[vite-shield]: https://img.shields.io/badge/Vite-8.4.5-646CFF?style=flat-square&logo=vite&logoColor=white
[vite-url]: https://vite.dev/
[docker-shield]: https://img.shields.io/badge/Docker-Compose-2496ED?style=flat-square&logo=docker&logoColor=white
[docker-url]: https://www.docker.com/
