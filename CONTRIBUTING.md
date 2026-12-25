# Contributing to Hookmend

Thank you for contributing to Hookmend. This guide covers the monorepo layout, local development workflows, test suites, adapter guidelines, and commit standards.

## Workspace Architecture

Hookmend is an ES module (`"type": "module"`) npm workspaces monorepo aligned at `v2.1.2`:

| Package | Path | Role |
| --- | --- | --- |
| `@hookmend/common` | [`packages/common`](packages/common) | Shared constants, MongoDB client/indexes (`MONGO_MAX_POOL_SIZE`), BullMQ queue producer, Pino redacted logger, SSRF IP/URL validator, structural diff/fingerprint/baseline/replay engine, and ChangeStream SSE watcher. |
| `@hookmend/api` | [`packages/api`](packages/api) | Express 5 gateway: raw-body HMAC ingestion (`POST /ingest/:sourceSlug`), prototype/depth payload guard, admin REST API (`/api/*`) with NoSQL/ReDoS sanitization, rate limiting, global security headers, `/health` cache, and `/api/sse`. |
| `@hookmend/worker` | [`packages/worker`](packages/worker) | BullMQ `process-event` & `analyze-drift` workers, Ajv Draft-07 validation, DNS-pinned `undici` delivery (`x-hookmend-signature`), backoff retries, dead-letter handling, reconciliation loop (`reconcileOnce`), and optional Gemini proposal client. |
| `@hookmend/dashboard` | [`packages/dashboard`](packages/dashboard) | React 18 (`18.3.1`) + Vite `8.4.5` + React Router `7.18.8` operator console (Overview, Live Feed, Quarantine, Proposals, Schemas, Sources, Status, Simulator, Guided Demo). |
| `@hookmend/simulator` | [`packages/simulator`](packages/simulator) | Synthetic payment-shaped HMAC sender CLI and mock downstream consumer receiver (`port 4001`) for local testing, demos, and fault injection. |

---

## Local Setup & Verification

### Prerequisites

- **Node.js `>= 20.19.0`** (CI runs Node 20 LTS; MongoDB driver `7.10.0` requires `>= 20.19.0`) and **npm `>= 10`**
- **Docker Engine & Docker Compose** (needed only for replica-set integration, exit, chaos, and load tests)

### 1. Clone, Install, and Configure

```bash
git clone https://github.com/Yuvaraj-ui132/hookmend.git
cd hookmend
npm ci
cp .env.example .env
```

> Never commit `.env` or any secrets. In production (`NODE_ENV=production`), `ADMIN_API_TOKEN` must be at least 24 characters and `REDIS_URL` must be explicitly configured.

### 2. Core Fast Checks (No Docker Required)

Run these checks before opening any pull request:

```bash
# Run all 40 Vitest files (536 tests; 2 Redis-gated files / 4 tests skip when Redis is absent locally)
npm test

# Verify the React dashboard production bundle compiles cleanly
npm run build:dashboard

# Verify production dependencies pass the high/critical security audit gate
npm audit --omit=dev --audit-level=high
```

---

## Replica-Set Integration, Exit & Chaos Tests (Docker Required)

ChangeStreams (`GET /api/sse`) and transactional schema promotion (`POST /api/proposals/:id/approve`) require a single-node MongoDB replica set (`rs0`) plus Redis 7:

```bash
# 1. Start MongoDB 7 (rs0) and Redis 7
docker compose -f infra/docker-compose.yml up -d

# 2. Seed sample sources (sim-payments, github-main) and v1 schemas
npm run seed

# 3. Run phased integration exit suites
npm run exit-test:phase1
npm run exit-test:phase2
npm run exit-test:phase3a
npm run exit-test:phase3b
npm run exit-test:phase4

# 4. Run CI-safe chaos scenarios (worker SIGKILL, Redis downtime, 100-way dedup race)
npm run chaos -- --ci --only C1,C2,C4

# Optional: full local chaos suite (C1-C7) and staged load test
npm run chaos
npm run load-test
```

When finished:

```bash
docker compose -f infra/docker-compose.yml down -v
```

---

## Adding a Provider Adapter

Webhook signature adapters verify raw HTTP bytes **before** JSON parsing and return a standardized result object (`docs/SPEC.md` §9).

### Registration Checklist

1. Create `packages/api/src/adapters/<adapter-name>.js` exporting `verify(rawBody, headers, secretOrCandidates, options)` (plus header constants so UI/tests stay synced). Accept either a single secret string or an ordered candidate list `[{ label: 'current', value }, { label: 'previous', value }]` using `verifyHmacCandidates` from `packages/api/src/adapters/secretCandidates.js` so all candidates are evaluated without early exit and `matchedSecret` is returned.
2. Register the module in `ADAPTERS` inside [`packages/api/src/routes/ingest.js`](packages/api/src/routes/ingest.js).
3. Add `<adapter-name>` to `VALID_ADAPTERS` in [`packages/api/src/routes/admin.js`](packages/api/src/routes/admin.js).
4. Document its required headers in `ADAPTER_HEADERS` inside [`packages/dashboard/src/pages/Sources.jsx`](packages/dashboard/src/pages/Sources.jsx).
5. Add unit tests covering valid signatures, malformed formats, wrong secrets, stale timestamps (if supported), and missing delivery IDs in `packages/api/test/unit/adapters.test.js`.

### Required Invariants (Do Not Bypass)

- **Raw-buffer HMAC & `timingSafeEqual`:** Compute digests directly from `rawBody` (`Buffer`) without re-serializing JSON, and compare fixed-length buffers using `crypto.timingSafeEqual`.
- **Replay window:** If the provider sends a timestamp header, reject both past and future skew outside `TIMESTAMP_TOLERANCE_SECONDS`.
- **Preserve downstream pipeline guards:** Do **not** skip `sanitizePayload` (`packages/api/src/routes/ingest.js`, strips `__proto__`/`constructor`/`prototype` and limits nesting to `20` levels), `ALLOWED_HEADERS` filtering, or worker-side DNS pinning + `redirect: 'manual'` SSRF checks.
- **No secret leakage:** Never log `secret`, raw signature headers, or env var names (`source.secretEnvVar`), and return only standardized error codes:
  - `SIGNATURE_MISSING`, `SIGNATURE_FORMAT`, `SIGNATURE_INVALID`
  - `TIMESTAMP_MISSING`, `TIMESTAMP_INVALID`, `TIMESTAMP_STALE`
  - `EVENT_ID_MISSING`, `EVENT_ID_INVALID`

### `generic-hmac` Signature Contract

`generic-hmac` requires:
- `x-gateway-timestamp`: epoch milliseconds decimal string (checked symmetrically within `±TIMESTAMP_TOLERANCE_SECONDS`).
- `x-gateway-delivery-id`: matches `/^[A-Za-z0-9_-]{8,128}$/` (`EVENT_ID_MISSING` if absent, `EVENT_ID_INVALID` if malformed).
- `x-gateway-signature`: `sha256=<64 lowercase hex>` of `HMAC-SHA256(secret, "${timestamp}.${deliveryId}.${rawBody}")` using the exact header strings and exact raw body bytes. The legacy `${timestamp}.${rawBody}` format is rejected.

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
String sig = "sha256=" + HexFormat.of().formatHex(mac.doFinal(rawBodyBytes));
```

```javascript
/**
 * Example adapter signature contract
 * @param {Buffer} rawBody
 * @param {Record<string, string>} headers - lowercased HTTP headers
 * @param {string | Array<{ label: 'current'|'previous', value: string }>} secretOrCandidates
 * @param {{ now?: number | (() => number) }} [options]
 * @returns {Promise<{
 *   ok: boolean,
 *   eventId: string | null,
 *   eventType: string | null,
 *   timestamp: number | null,
 *   matchedSecret: 'current' | 'previous' | null,
 *   error: string | null
 * }>}
 */
export async function verify(rawBody, headers, secretOrCandidates, options = {}) {
  // Verify header presence, format, timestamp tolerance, and constant-time HMAC over all candidates
}
```

---

## Branches & Commit Conventions

- Branch naming: `feat/<topic>`, `fix/<topic>`, `security/<topic>`, `docs/<topic>`, `chore/<topic>`.
- Commit messages follow **Conventional Commits**: `<type>(<scope>): <summary>`
  - `feat(api): add stripe webhook adapter`
  - `fix(worker): handle empty backoff delay during recovery`
  - `security(hardening): tighten regex escaping in admin queries`
  - `docs(oss): update quickstart instructions`
- Target pull requests against `master` and complete [`.github/PULL_REQUEST_TEMPLATE.md`](.github/PULL_REQUEST_TEMPLATE.md).
