# Hookmend System Architecture

This document describes Hookmend's internal request flow, MongoDB persistence & indexing design, BullMQ worker execution, failure recovery loop, and redacted schema-drift repair pipeline. For API contracts and decision history (`D1`–`D60`), see [SPEC.md](SPEC.md).

---

## End-to-End Data Flow

```mermaid
flowchart TB
    subgraph Producers["External Producers"]
        GH["GitHub Webhooks"]
        HMAC["Generic HMAC Senders & Simulator"]
    end

    subgraph API["Gateway API (@hookmend/api - Express 5)"]
        GHDR["Global Headers & Timeouts (15s / 30s)"]
        ING["POST /ingest/:sourceSlug (rawBody + adapter.verify)"]
        GUARD["sanitizePayload (strip proto keys, max depth 20)"]
        ADMIN["Admin REST & SSE (/api/* - Bearer auth, rate-limit, NoSQL/ReDoS guards)"]
        SSE["Shared ChangeStream SSE Hub (GET /api/sse)"]
    end

    subgraph Mongo["MongoDB 7 Replica Set (rs0)"]
        C_SRC[("sources")]
        C_EVT[("events (unique dedup & TTL expireAt)")]
        C_SCH[("schemas (partial active index)")]
        C_PROP[("proposals (partial pending index)")]
        C_AUD[("audit_log (90-day TTL)")]
    end

    subgraph Redis["Redis 7 / BullMQ"]
        Q_EVT["Queue: process-event"]
        Q_DRIFT["Queue: analyze-drift"]
    end

    subgraph Worker["Background Workers (@hookmend/worker)"]
        PE["processEvent (Ajv validate & classify)"]
        DEL["deliverEvent (DNS-pinned undici.Agent, no 3xx, optional HMAC)"]
        AD["analyzeDrift (diff, baseline, redacted Gemini, replay)"]
        REC["reconcileOnce (periodic recovery loop)"]
    end

    subgraph Target["Downstream Consumers"]
        CONS["Configured downstreamUrl"]
    end

    subgraph UI["Operator Console (@hookmend/dashboard)"]
        SPA["React 18 + Vite 8.4.5 + React Router 7"]
    end

    GH -->|"x-hub-signature-256"| ING
    HMAC -->|"x-gateway-signature + timestamp"| ING
    GHDR --> ING
    ING -->|"Lookup active source"| C_SRC
    ING --> GUARD
    GUARD -->|"insertOne (E11000 = deduplicated:true)"| C_EVT
    ING -->|"Enqueue eventObjectId_v0"| Q_EVT
    ING -->|"HTTP 200 ok"| Producers

    Q_EVT --> PE
    PE -->|"Read active schema"| C_SCH
    PE -->|"Valid payload: HTTP POST"| DEL
    DEL -->|"x-hookmend-event-id / signature"| CONS
    PE -->|"Validation failure: status=quarantined"| C_EVT
    PE -->|"Enqueue drift fingerprint"| Q_DRIFT

    Q_DRIFT --> AD
    AD -->|"Sample quarantined payloads & replay"| C_EVT
    AD -->|"Write pending_review proposal"| C_PROP

    REC -->|"Re-enqueue received, requeue_pending, stale jobs"| Q_EVT

    Mongo -.->|"db.watch ($project strips payload & headers)"| SSE
    SSE -->|"EventSource-over-fetch stream"| SPA
    SPA -->|"Review, edit, approve / reject"| ADMIN
    ADMIN -->|"MongoDB transaction: promote schema + requeue"| Mongo
```

---

## Ingestion & Request Guards (`@hookmend/api`)

1. **Global HTTP Hardening (`packages/api/src/server.js`, `main.js`)**
   - `app.disable('x-powered-by')` removes framework headers.
   - `secureHeaders` runs at the root Express level across `/health`, `/ingest/:sourceSlug`, and `/api/*`, setting `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, and `Cache-Control: no-store` (`GET /api/sse` overrides `Cache-Control` to `no-cache`).
   - HTTP server sockets set `headersTimeout = 15000` ms and `requestTimeout = 30000` ms.
   - `/ingest/:sourceSlug` uses per-source rate limiting keyed by `sourceSlug:ip`; `/api/*` uses IP-based rate limiting (`ADMIN_RATE_LIMIT_MAX`).

2. **Raw-Buffer Verification & Sanitization (`packages/api/src/routes/ingest.js`)**
   - `rawBodyMiddleware` reads unparsed bytes up to `MAX_BODY_SIZE` (`524288` bytes default, `413 PAYLOAD_TOO_LARGE` above).
   - Adapters (`github`, `generic-hmac`) verify signatures via `crypto.timingSafeEqual` over raw bytes **before** `JSON.parse`, checking `±TIMESTAMP_TOLERANCE_SECONDS` (`300s` default) on `generic-hmac`.
   - `sanitizePayload` strips `__proto__` own properties recursively (preserving `constructor` and `prototype` payload fields) and rejects payloads nested beyond `20` levels (`400 INVALID_PAYLOAD`).
   - Headers are allow-listed (`ALLOWED_HEADERS`); signature headers are stripped prior to storage, and `rawBodyHash` (`sha256`) records body integrity without printing payload contents to logs.

3. **Persistence-First Idempotency**
   - Events insert into MongoDB (`status: 'received'`) before returning HTTP `200`.
   - The unique compound index `{ sourceId: 1, eventId: 1 }` ensures concurrent identical deliveries trigger MongoDB `E11000`, returning `200 { ok: true, eventId, deduplicated: true }` cleanly.
   - Queueing (`process-event`) uses fail-fast producer settings (`queue.enqueue`); if Redis is unavailable during ingest, the error is logged and the stored event is later recovered by `reconcileOnce`.

---

## Worker Delivery, SSRF Pinning & Reconciliation (`@hookmend/worker`)

### Event Processing (`processEvent`)
- Evaluates the payload against the active JSON Schema (`schemas` where `{ sourceId, eventType, active: true }`) compiled with Ajv (`allErrors: true`).
- If validation passes (or no active schema is registered), `deliverEvent` sends a downstream HTTP `POST`:
  - **DNS-Pinned Delivery (`packages/worker/src/delivery.js`):** Validates the URL scheme/credentials via `validateDownstreamUrl`, resolves DNS **once** per delivery, validates every returned address against `isBlockedAddress`, pins TCP connections via `undici.Agent`, and disables redirects (`redirect: 'manual'`, classifying `3xx` as non-retryable `DOWNSTREAM_REDIRECT`).
  - **Consumer Headers:** Emits `x-hookmend-event-id`, `x-hookmend-event-type`, and `x-hookmend-attempt`. When `OUTGOING_SIGNING_SECRET` is configured, attaches `x-hookmend-timestamp` and `x-hookmend-signature: sha256=<hex>` over `${timestamp}.${eventId}.${rawJsonBody}` (matching `x-hookmend-event-id`; consumers must include `x-hookmend-event-id` when verifying).
- Retryable errors (`5xx`, `408`, `429`, network errors) follow exponential backoff (`computeBackoff`, default 5 attempts). Terminal failures and SSRF/redirect blocks transition events to `dead` with `expireAt` (`EVENT_TTL_DAYS`, default 14 days).

### Periodic Reconciliation (`reconcileOnce`)
Every `RECONCILE_INTERVAL_MS` (`300000ms` default), a single reconciler sweep queries MongoDB for:
1. Unqueued `received` events older than `RECONCILE_MIN_AGE_MS` -> enqueues `${_id}_v0`.
2. `requeue_pending` events -> enqueues `${_id}_rq${requeueSeq}`.
3. Stale `processing` or `failed` events whose `statusChangedAt` / `updatedAt` exceeds `STALE_JOB_THRESHOLD_MS` -> atomically transitions to `requeue_pending` (incrementing `requeueSeq`) and enqueues recovery jobs for at-least-once delivery after Redis crashes or flushes.

---

## MongoDB Collections & Indexes (`packages/common/src/db/client.js`)

| Collection | Key Indexes | Purpose |
| --- | --- | --- |
| `sources` | `{ slug: 1 }` (unique), `{ active: 1 }` | Source definitions, adapter selection, `secretEnvVar` reference, and `downstreamUrl`. |
| `events` | `{ sourceId: 1, eventId: 1 }` (unique), `{ status: 1, receivedAt: -1 }`, `{ driftFingerprint: 1 }`, `{ sourceId: 1, eventType: 1, status: 1 }`, `{ proposalId: 1 }`, `{ expireAt: 1 }` (TTL sparse `expireAfterSeconds: 0`) | Durable event state machine (`received`, `processing`, `delivered`, `quarantined`, `failed`, `dead`, `requeue_pending`). |
| `schemas` | `{ sourceId: 1, eventType: 1, version: 1 }` (unique), `{ sourceId: 1, eventType: 1 }` (unique partial `active: true`) | Versioned JSON Schema Draft-07 contracts; guarantees at most one active version per `(sourceId, eventType)`. |
| `proposals` | `{ sourceId: 1, eventType: 1, driftFingerprint: 1 }` (unique partial `status: 'pending_review'`), `{ status: 1, createdAt: -1 }` | Deduplicated drift-repair proposals awaiting human review (`pending_review`, `approved`, `rejected`). |
| `audit_log` | `{ entityType: 1, entityId: 1, timestamp: -1 }`, `{ actor: 1, timestamp: -1 }`, `{ timestamp: -1 }` (TTL 90 days) | Append-only governance trail for activations, rejections, requeues, and source changes. |

---

## Redacted Drift Analysis & Transactional Repair

```mermaid
sequenceDiagram
    participant W as "processEvent Worker"
    participant Q as "BullMQ analyze-drift"
    participant AD as "analyzeDrift Worker"
    participant AI as "Google Gemini (Optional)"
    participant UI as "Operator Dashboard"
    participant DB as "MongoDB rs0"

    W->>DB: "Mark event quarantined + compute driftFingerprint"
    W->>Q: "Enqueue drift analysis"
    Q->>AD: "Consume drift job"
    AD->>AD: "computeStructuralDiff + buildBaselineSchema"
    opt "ENABLE_AI=true within Redis RPD/RPM quota"
        AD->>AD: "redactSchema(baseSchema) (strip enums/examples/values)"
        AD->>AI: "Send structural diff + redacted schema only"
        AI-->>AD: "Candidate JSON Schema + rationale"
        AD->>AD: "validateAiOutput containment & compile check"
    end
    AD->>DB: "replayEvents in-memory + insert pending_review proposal"
    DB-->>UI: "SSE ChangeStream event (metadata only, no payloads)"
    UI->>DB: "POST /api/proposals/:id/approve (MongoDB Transaction)"
    DB->>DB: "Deactivate v(N), insert active v(N+1), move events to requeue_pending"
```

- **Strict PII Boundary:** `redactSchema` keeps only JSON Schema structural keywords (`$schema`, `type`, `properties`, `required`, `items`, `additionalProperties`, `anyOf`, `oneOf`, `allOf`, `format`). Neither sample payload values nor raw PII ever leave Hookmend to the LLM or to the browser SSE stream (`db.watch` projects `{ payload: 0, headers: 0, rawBodyHash: 0 }`).
- **Fail-Safe AI Fallback:** If `ENABLE_AI=false`, daily Redis quota (`gemini:rpd:<date>`) is exhausted, or `validateAiOutput` rejects the model's candidate, Hookmend preserves the deterministic baseline proposal with `aiUsed: false` and explicit `aiFailureReason`.
- **Human-Gated Promotion:** Approving a proposal executes inside a MongoDB replica-set transaction checking `baseSchemaVersion` optimism (`409 STALE_BASE` on conflict) and replay status before atomically promoting the schema and requeueing quarantined events.
