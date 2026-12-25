import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { MongoClient, ObjectId } from 'mongodb';
import supertest from 'supertest';
import crypto from 'node:crypto';
import { createApp } from '../../src/server.js';
import { createQueue } from '../../src/queue/stub.js';
import { connectDb } from '../../src/db/client.js';
import logger from '../../src/logger.js';

// ─── Test Setup ───────────────────────────────────────────────────────────────

let mongod, mongoClient, db, app, request, queue;
const SECRET = 'integration-test-secret';
const SIM_SOURCE_SLUG = 'test-sim';
const GH_SOURCE_SLUG = 'test-github';
let simSourceId, ghSourceId;

function signGenericHmac(secret, timestamp, deliveryId, rawBodyStr) {
  return 'sha256=' + crypto.createHmac('sha256', secret).update(`${timestamp}.${deliveryId}.${rawBodyStr}`).digest('hex');
}

function signGithub(secret, rawBody) {
  return 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
}

function makeGenericHeaders(body, secret, opts = {}) {
  const ts = opts.timestamp ?? String(Date.now());
  const deliveryId = opts.deliveryId ?? crypto.randomUUID();
  return {
    'content-type': 'application/json',
    'x-gateway-signature': signGenericHmac(secret, ts, deliveryId, body),
    'x-gateway-timestamp': ts,
    'x-gateway-delivery-id': deliveryId,
  };
}

function makeGithubHeaders(body, secret, opts = {}) {
  return {
    'content-type': 'application/json',
    'x-hub-signature-256': signGithub(secret, Buffer.from(body)),
    'x-github-delivery': opts.deliveryId ?? crypto.randomUUID(),
    'x-github-event': opts.eventType ?? 'push',
  };
}

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  const uri = mongod.getUri() + 'hookmend_test';

  // Override MONGODB_URI for this test run
  process.env.MONGODB_URI = uri;
  process.env.INGEST_RATE_LIMIT_MAX = '1000';
  process.env.INGEST_RATE_LIMIT_WINDOW_MS = '60000';
  process.env[`SIM_TEST_SECRET`] = SECRET;
  process.env[`GITHUB_TEST_SECRET`] = SECRET;

  mongoClient = await connectDb(uri);
  db = mongoClient.db();

  // Seed two test sources
  const now = new Date();
  const simRes = await db.collection('sources').insertOne({
    slug: SIM_SOURCE_SLUG,
    name: 'Test Simulator',
    adapter: 'generic-hmac',
    secretEnvVar: 'SIM_TEST_SECRET',
    downstreamUrl: 'http://localhost:4001/receive',
    active: true,
    createdAt: now,
    updatedAt: now,
  });
  simSourceId = simRes.insertedId;

  const ghRes = await db.collection('sources').insertOne({
    slug: GH_SOURCE_SLUG,
    name: 'Test GitHub',
    adapter: 'github',
    secretEnvVar: 'GITHUB_TEST_SECRET',
    downstreamUrl: 'http://localhost:4001/receive',
    active: true,
    createdAt: now,
    updatedAt: now,
  });
  ghSourceId = ghRes.insertedId;

  // Inactive source
  await db.collection('sources').insertOne({
    slug: 'test-inactive',
    name: 'Inactive Source',
    adapter: 'generic-hmac',
    secretEnvVar: 'SIM_TEST_SECRET',
    downstreamUrl: 'http://localhost:4001/receive',
    active: false,
    createdAt: now,
    updatedAt: now,
  });

  // Source with missing env var
  await db.collection('sources').insertOne({
    slug: 'test-no-secret',
    name: 'No Secret Source',
    adapter: 'generic-hmac',
    secretEnvVar: 'THIS_ENV_VAR_DOES_NOT_EXIST_AT_ALL',
    downstreamUrl: 'http://localhost:4001/receive',
    active: true,
    createdAt: now,
    updatedAt: now,
  });

  queue = createQueue();
  const cfg = {
    PORT: 0,
    NODE_ENV: 'test',
    MONGODB_URI: uri,
    MAX_BODY_SIZE: 524288,
    TIMESTAMP_TOLERANCE_SECONDS: 300,
    INGEST_RATE_LIMIT_MAX: 1000,
    INGEST_RATE_LIMIT_WINDOW_MS: 60000,
    EVENT_TTL_DAYS: 14,
    LOG_LEVEL: 'silent',
    VERSION: '0.2.0',
  };
  app = createApp({ db, queue, config: cfg });
  request = supertest(app);
});

afterAll(async () => {
  await mongoClient.close();
  await mongod.stop();
});

beforeEach(() => {
  queue.jobs.length = 0;
});

// ─── Happy Path: generic-hmac ─────────────────────────────────────────────────

describe('POST /ingest/:sourceSlug - generic-hmac happy path', () => {
  it('returns 200 ok:true deduplicated:false; doc stored; queue enqueued', async () => {
    const body = JSON.stringify({ event: 'payment.created', orderId: 'o-001', amount: 1000 });
    const headers = makeGenericHeaders(body, SECRET);

    const res = await request
      .post(`/ingest/${SIM_SOURCE_SLUG}`)
      .set(headers)
      .send(body);

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.deduplicated).toBe(false);
    expect(typeof res.body.eventId).toBe('string');

    // Document stored
    const doc = await db.collection('events').findOne({ eventId: headers['x-gateway-delivery-id'] });
    expect(doc).not.toBeNull();
    expect(doc.status).toBe('received');
    expect(doc.expireAt).toBeUndefined(); // OMIT entirely, not null
    expect(doc.deliveryAttempts).toBe(0);

    // Queue enqueued
    expect(queue.jobs.length).toBe(1);
    expect(queue.jobs[0].jobName).toBe('process-event');

    // X-Request-Id in response
    expect(res.headers['x-request-id']).toBeTruthy();
  });
});

// ─── Happy Path: github ───────────────────────────────────────────────────────

describe('POST /ingest/:sourceSlug - github adapter happy path', () => {
  it('returns 200 for valid github webhook', async () => {
    const body = JSON.stringify({ ref: 'refs/heads/main', pusher: { name: 'octocat' } });
    const headers = makeGithubHeaders(body, SECRET);

    const res = await request
      .post(`/ingest/${GH_SOURCE_SLUG}`)
      .set(headers)
      .send(body);

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.deduplicated).toBe(false);

    const doc = await db.collection('events').findOne({ eventId: headers['x-github-delivery'] });
    expect(doc).not.toBeNull();
    expect(doc.eventType).toBe('push');
    expect(doc.status).toBe('received');
  });
});

// ─── Deduplication: sequential ────────────────────────────────────────────────

describe('Deduplication', () => {
  it('byte-identical replay returns 200 deduplicated:true with 1 document and 1 job', async () => {
    const deliveryId = `dup-exact-${Date.now()}`;
    const body = JSON.stringify({ event: 'payment.created', orderId: 'dup-exact' });
    const headers = makeGenericHeaders(body, SECRET, { deliveryId });

    const res1 = await request.post(`/ingest/${SIM_SOURCE_SLUG}`).set(headers).send(body);
    expect(res1.status).toBe(200);
    expect(res1.body.deduplicated).toBe(false);

    const res2 = await request.post(`/ingest/${SIM_SOURCE_SLUG}`).set(headers).send(body);
    expect(res2.status).toBe(200);
    expect(res2.body.deduplicated).toBe(true);

    const count = await db.collection('events').countDocuments({ eventId: deliveryId });
    expect(count).toBe(1);
    expect(queue.jobs.length).toBe(1);
  });

  it('sequential duplicate returns deduplicated:true with 1 document', async () => {
    const deliveryId = `dup-seq-${Date.now()}`;
    const body = JSON.stringify({ event: 'payment.created', orderId: 'dup-seq' });
    const headers = makeGenericHeaders(body, SECRET, { deliveryId });

    const res1 = await request.post(`/ingest/${SIM_SOURCE_SLUG}`).set(headers).send(body);
    expect(res1.status).toBe(200);
    expect(res1.body.deduplicated).toBe(false);

    // Second call must use same timestamp/signature (already signed) — but timestamp may be stale
    // So we need a fresh sig but same deliveryId
    const headers2 = makeGenericHeaders(body, SECRET, { deliveryId });
    const res2 = await request.post(`/ingest/${SIM_SOURCE_SLUG}`).set(headers2).send(body);
    expect(res2.status).toBe(200);
    expect(res2.body.deduplicated).toBe(true);

    const count = await db.collection('events').countDocuments({ eventId: deliveryId });
    expect(count).toBe(1);
  });

  it('10 concurrent identical requests produce exactly 1 document, exactly 1 deduplicated:false', async () => {
    const deliveryId = `dup-conc-${Date.now()}`;
    const body = JSON.stringify({ event: 'payment.created', orderId: 'dup-conc' });

    const promises = Array.from({ length: 10 }, () => {
      const headers = makeGenericHeaders(body, SECRET, { deliveryId });
      return request.post(`/ingest/${SIM_SOURCE_SLUG}`).set(headers).send(body);
    });

    const results = await Promise.all(promises);

    const notDups = results.filter(r => r.status === 200 && r.body.deduplicated === false);
    const dups = results.filter(r => r.status === 200 && r.body.deduplicated === true);

    expect(notDups.length).toBe(1);
    expect(dups.length).toBe(9);

    const count = await db.collection('events').countDocuments({ eventId: deliveryId });
    expect(count).toBe(1);
  });
});

// ─── Bad Signature ────────────────────────────────────────────────────────────

describe('Bad signature', () => {
  it('returns 401 SIGNATURE_INVALID and stores no document', async () => {
    const deliveryId = `badsig-${Date.now()}`;
    const body = JSON.stringify({ event: 'payment.created' });
    const headers = makeGenericHeaders(body, 'wrong-secret', { deliveryId });

    const res = await request.post(`/ingest/${SIM_SOURCE_SLUG}`).set(headers).send(body);
    expect(res.status).toBe(401);
    expect(res.body.error).toBe('SIGNATURE_INVALID');

    const count = await db.collection('events').countDocuments({ eventId: deliveryId });
    expect(count).toBe(0);
  });

  it('returns 401 SIGNATURE_INVALID when valid signature is replayed with modified x-gateway-delivery-id', async () => {
    const originalDeliveryId = `orig-replay-${Date.now()}`;
    const substitutedDeliveryId = `sub-replay-${Date.now()}`;
    const body = JSON.stringify({ event: 'payment.created', orderId: 'replay-sub-001' });
    const headers = makeGenericHeaders(body, SECRET, { deliveryId: originalDeliveryId });

    // Attacker swaps deliveryId while keeping valid captured signature & timestamp
    const tamperedHeaders = {
      ...headers,
      'x-gateway-delivery-id': substitutedDeliveryId,
    };

    const res = await request.post(`/ingest/${SIM_SOURCE_SLUG}`).set(tamperedHeaders).send(body);
    expect(res.status).toBe(401);
    expect(res.body.error).toBe('SIGNATURE_INVALID');

    const count = await db.collection('events').countDocuments({ eventId: substitutedDeliveryId });
    expect(count).toBe(0);
  });

  it('generic: same body, two delivery IDs: both stored', async () => {
    const firstId = `gen-repeat-1-${Date.now()}`;
    const secondId = `gen-repeat-2-${Date.now()}`;
    const body = JSON.stringify({ event: 'payment.created', orderId: 'repeat-001', amount: 500 });

    const res1 = await request
      .post(`/ingest/${SIM_SOURCE_SLUG}`)
      .set(makeGenericHeaders(body, SECRET, { deliveryId: firstId }))
      .send(body);
    expect(res1.status).toBe(200);
    expect(res1.body.deduplicated).toBe(false);

    const res2 = await request
      .post(`/ingest/${SIM_SOURCE_SLUG}`)
      .set(makeGenericHeaders(body, SECRET, { deliveryId: secondId }))
      .send(body);
    expect(res2.status).toBe(200);
    expect(res2.body.deduplicated).toBe(false);

    const doc1 = await db.collection('events').findOne({ eventId: firstId });
    const doc2 = await db.collection('events').findOne({ eventId: secondId });
    expect(doc1).not.toBeNull();
    expect(doc2).not.toBeNull();
    expect(doc1.bodyDedupKey).toBeUndefined();
    expect(doc2.bodyDedupKey).toBeUndefined();
    expect(queue.jobs.length).toBe(2);
  });
});

// ─── Stale timestamps ─────────────────────────────────────────────────────────

describe('Timestamp validation', () => {
  it('returns 401 TIMESTAMP_STALE for too-old timestamp', async () => {
    const body = JSON.stringify({ event: 'payment.created' });
    const ts = String(Date.now() - 400_000);
    const deliveryId = crypto.randomUUID();
    const headers = {
      'content-type': 'application/json',
      'x-gateway-signature': signGenericHmac(SECRET, ts, deliveryId, body),
      'x-gateway-timestamp': ts,
      'x-gateway-delivery-id': deliveryId,
    };

    const res = await request.post(`/ingest/${SIM_SOURCE_SLUG}`).set(headers).send(body);
    expect(res.status).toBe(401);
    expect(res.body.error).toBe('TIMESTAMP_STALE');
  });

  it('returns 401 TIMESTAMP_STALE for far-future timestamp', async () => {
    const body = JSON.stringify({ event: 'payment.created' });
    const ts = String(Date.now() + 400_000);
    const deliveryId = crypto.randomUUID();
    const headers = {
      'content-type': 'application/json',
      'x-gateway-signature': signGenericHmac(SECRET, ts, deliveryId, body),
      'x-gateway-timestamp': ts,
      'x-gateway-delivery-id': deliveryId,
    };

    const res = await request.post(`/ingest/${SIM_SOURCE_SLUG}`).set(headers).send(body);
    expect(res.status).toBe(401);
    expect(res.body.error).toBe('TIMESTAMP_STALE');
  });

  it('returns 400 INVALID_TIMESTAMP for missing timestamp', async () => {
    const body = JSON.stringify({ event: 'payment.created' });
    const ts = String(Date.now());
    const deliveryId = crypto.randomUUID();
    const headers = {
      'content-type': 'application/json',
      'x-gateway-signature': signGenericHmac(SECRET, ts, deliveryId, body),
      'x-gateway-delivery-id': deliveryId,
    };

    const res = await request.post(`/ingest/${SIM_SOURCE_SLUG}`).set(headers).send(body);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('INVALID_TIMESTAMP');
  });
});

// ─── Invalid JSON ─────────────────────────────────────────────────────────────

describe('Invalid JSON', () => {
  it('returns 400 INVALID_JSON and stores no document when JSON is invalid', async () => {
    const deliveryId = `badjson-${Date.now()}`;
    const rawStr = 'this is not json {{{';
    const ts = String(Date.now());
    const headers = {
      'content-type': 'application/json',
      'x-gateway-signature': signGenericHmac(SECRET, ts, deliveryId, rawStr),
      'x-gateway-timestamp': ts,
      'x-gateway-delivery-id': deliveryId,
    };

    const res = await request
      .post(`/ingest/${SIM_SOURCE_SLUG}`)
      .set(headers)
      .set('Content-Type', 'application/json')
      .send(rawStr);

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('INVALID_JSON');

    const count = await db.collection('events').countDocuments({ eventId: deliveryId });
    expect(count).toBe(0);
  });
});

// ─── Source not found / inactive ─────────────────────────────────────────────

describe('Source lookup', () => {
  it('returns 404 SOURCE_NOT_FOUND for unknown slug', async () => {
    const body = JSON.stringify({ event: 'test' });
    const headers = makeGenericHeaders(body, SECRET);
    const res = await request.post('/ingest/does-not-exist').set(headers).send(body);
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('SOURCE_NOT_FOUND');
  });

  it('returns 404 SOURCE_NOT_FOUND for inactive source', async () => {
    const body = JSON.stringify({ event: 'test' });
    const headers = makeGenericHeaders(body, SECRET);
    const res = await request.post('/ingest/test-inactive').set(headers).send(body);
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('SOURCE_NOT_FOUND');
  });
});

// ─── Missing secret env var ──────────────────────────────────────────────────

describe('Missing secretEnvVar', () => {
  it('returns 500 and response does not contain env var name', async () => {
    const body = JSON.stringify({ event: 'payment.created' });
    const headers = makeGenericHeaders(body, SECRET);

    const res = await request.post('/ingest/test-no-secret').set(headers).send(body);
    expect(res.status).toBe(500);
    expect(res.body.error).toBe('INTERNAL_ERROR');
    // Must not leak the env var name
    expect(JSON.stringify(res.body)).not.toContain('THIS_ENV_VAR_DOES_NOT_EXIST_AT_ALL');
  });

  it('continues to ingest for a pre-existing source whose stored secretEnvVar does not end with _SECRET', async () => {
    const legacyVar = 'LEGACY_INGEST_KEY_VALUE';
    process.env[legacyVar] = SECRET;
    try {
      const now = new Date();
      await db.collection('sources').insertOne({
        slug: 'test-legacy-env',
        name: 'Legacy Env Source',
        adapter: 'generic-hmac',
        secretEnvVar: legacyVar,
        downstreamUrl: 'http://localhost:4001/receive',
        active: true,
        createdAt: now,
        updatedAt: now,
      });
      const body = JSON.stringify({ event: 'payment.created', orderId: 'legacy-1' });
      const res = await request
        .post('/ingest/test-legacy-env')
        .set(makeGenericHeaders(body, SECRET))
        .send(body);
      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
    } finally {
      delete process.env[legacyVar];
    }
  });
});

// ─── Oversized body ──────────────────────────────────────────────────────────

describe('Oversized body', () => {
  it('returns 413 PAYLOAD_TOO_LARGE for body > MAX_BODY_SIZE', async () => {
    // MAX_BODY_SIZE default 524288; we send 1MB
    const bigBody = 'x'.repeat(600_000);
    const res = await request
      .post(`/ingest/${SIM_SOURCE_SLUG}`)
      .set('content-type', 'application/json')
      .set('x-gateway-signature', 'sha256=' + 'a'.repeat(64))
      .set('x-gateway-timestamp', String(Date.now()))
      .set('x-gateway-delivery-id', crypto.randomUUID())
      .send(bigBody);

    expect(res.status).toBe(413);
    expect(res.body.error).toBe('PAYLOAD_TOO_LARGE');
  });
});

// ─── Header sanitization ─────────────────────────────────────────────────────

describe('Header sanitization', () => {
  it('stored event headers never contain signature values', async () => {
    const deliveryId = `hdrtest-${Date.now()}`;
    const body = JSON.stringify({ event: 'payment.created', orderId: 'hdr-001' });
    const headers = makeGenericHeaders(body, SECRET, { deliveryId });

    const res = await request.post(`/ingest/${SIM_SOURCE_SLUG}`).set(headers).send(body);
    expect(res.status).toBe(200);

    const doc = await db.collection('events').findOne({ eventId: deliveryId });
    const storedHeaders = doc.headers;
    expect(storedHeaders['x-gateway-signature']).toBeUndefined();
    expect(storedHeaders['x-hub-signature-256']).toBeUndefined();
    // Allow-listed headers should be present
    expect(storedHeaders['x-gateway-delivery-id']).toBe(deliveryId);
  });
});

// ─── X-Request-Id ────────────────────────────────────────────────────────────

describe('X-Request-Id header', () => {
  it('echoes valid X-Request-Id from client', async () => {
    const body = JSON.stringify({ event: 'payment.created', reqTest: 'echo' });
    const headers = makeGenericHeaders(body, SECRET);
    const myReqId = 'client-req-12345678';

    const res = await request
      .post(`/ingest/${SIM_SOURCE_SLUG}`)
      .set(headers)
      .set('x-request-id', myReqId)
      .send(body);

    expect(res.headers['x-request-id']).toBe(myReqId);
  });

  it('generates X-Request-Id if not provided', async () => {
    const body = JSON.stringify({ event: 'payment.created', reqTest: 'gen' });
    const headers = makeGenericHeaders(body, SECRET);

    const res = await request.post(`/ingest/${SIM_SOURCE_SLUG}`).set(headers).send(body);
    expect(res.headers['x-request-id']).toBeTruthy();
    expect(res.headers['x-request-id'].length).toBeGreaterThanOrEqual(8);
  });
});

// ─── /health ─────────────────────────────────────────────────────────────────

describe('GET /health', () => {
  it('returns correct shape', async () => {
    const res = await request.get('/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toMatch(/^(ok|degraded)$/);
    expect(typeof res.body.uptime).toBe('number');
    expect(res.body.mongo).toMatch(/^(connected|disconnected)$/);
    expect(res.body.redis).toBe('not_configured');
    expect(typeof res.body.version).toBe('string');
    expect(typeof res.body.timestamp).toBe('string');
  });
});

// ─── Prototype Pollution, Nesting Depth, & Global Security Headers ───────────

function buildNestedObject(depth) {
  let obj = { leaf: 'ok' };
  for (let i = 1; i < depth; i++) {
    obj = { nested: obj };
  }
  return obj;
}

describe('Payload depth & prototype pollution guards + global security headers', () => {
  it('accepts payloads up to 20 nesting levels and rejects > 20 levels with 400 INVALID_PAYLOAD', async () => {
    const okPayload = buildNestedObject(20); // spread keeps root at depth 1 -> deepest leaf obj at depth 20
    const okBody = JSON.stringify({ event: 'payment.created', ...okPayload });
    const okHeaders = makeGenericHeaders(okBody, SECRET);
    const okRes = await request.post(`/ingest/${SIM_SOURCE_SLUG}`).set(okHeaders).send(okBody);
    expect(okRes.status).toBe(200);

    const tooDeepPayload = buildNestedObject(21); // 21 nested object levels > 20 max
    const badDeliveryId = `deep-fail-${Date.now()}`;
    const badBody = JSON.stringify({ event: 'payment.created', ...tooDeepPayload });
    const badHeaders = makeGenericHeaders(badBody, SECRET, { deliveryId: badDeliveryId });

    const badRes = await request.post(`/ingest/${SIM_SOURCE_SLUG}`).set(badHeaders).send(badBody);
    expect(badRes.status).toBe(400);
    expect(badRes.body.error).toBe('INVALID_PAYLOAD');

    const stored = await db.collection('events').findOne({ eventId: badDeliveryId });
    expect(stored).toBeNull();
  });

  it('strips __proto__ recursively while keeping constructor and prototype fields in ingested payloads', async () => {
    const deliveryId = `proto-${Date.now()}`;
    const rawJson =
      '{"event":"payment.created","constructor":"top-ctor","prototype":"top-proto","__proto__":{"polluted":"yes"},"nested":{"__proto__":{"deepPolluted":"yes"},"constructor":{"prototype":{"pwn":true}},"prototype":{"x":1},"safe":"value"}}';
    const headers = makeGenericHeaders(rawJson, SECRET, { deliveryId });

    const res = await request.post(`/ingest/${SIM_SOURCE_SLUG}`).set(headers).send(rawJson);
    expect(res.status).toBe(200);
    expect(({}).polluted).toBeUndefined();
    expect(({}).deepPolluted).toBeUndefined();

    const doc = await db.collection('events').findOne({ eventId: deliveryId });
    expect(doc).not.toBeNull();
    expect(Object.hasOwn(doc.payload, '__proto__')).toBe(false);
    expect(Object.hasOwn(doc.payload, 'constructor')).toBe(true);
    expect(doc.payload.constructor).toBe('top-ctor');
    expect(Object.hasOwn(doc.payload, 'prototype')).toBe(true);
    expect(doc.payload.prototype).toBe('top-proto');
    expect(Object.hasOwn(doc.payload.nested, '__proto__')).toBe(false);
    expect(Object.hasOwn(doc.payload.nested, 'constructor')).toBe(true);
    expect(doc.payload.nested.constructor).toEqual({ prototype: { pwn: true } });
    expect(Object.hasOwn(doc.payload.nested, 'prototype')).toBe(true);
    expect(doc.payload.nested.prototype).toEqual({ x: 1 });
    expect(doc.payload.nested.safe).toBe('value');
  });

  it('emits global security headers and omits X-Powered-By on /health and /ingest/:sourceSlug', async () => {
    const healthRes = await request.get('/health');
    expect(healthRes.status).toBe(200);
    expect(healthRes.headers['x-content-type-options']).toBe('nosniff');
    expect(healthRes.headers['x-frame-options']).toBe('DENY');
    expect(healthRes.headers['referrer-policy']).toBe('no-referrer');
    expect(healthRes.headers['cache-control']).toBe('no-store');
    expect(healthRes.headers['x-powered-by']).toBeUndefined();

    const body = JSON.stringify({ event: 'payment.created', orderId: 'hdr-sec-1' });
    const headers = makeGenericHeaders(body, SECRET);
    const ingestRes = await request.post(`/ingest/${SIM_SOURCE_SLUG}`).set(headers).send(body);
    expect(ingestRes.status).toBe(200);
    expect(ingestRes.headers['x-content-type-options']).toBe('nosniff');
    expect(ingestRes.headers['x-frame-options']).toBe('DENY');
    expect(ingestRes.headers['referrer-policy']).toBe('no-referrer');
    expect(ingestRes.headers['x-powered-by']).toBeUndefined();
  });
});

// ─── Adapter-Specific Replay & Dedup Rules ────────────────────────────────────

describe('Adapter-specific replay protection & body dedup', () => {
  it('generic: delivery ID with "." gets 400', async () => {
    const badDeliveryId = `bad.delivery.${Date.now()}`;
    const body = JSON.stringify({ event: 'payment.created', orderId: 'dot-id-1' });
    const headers = makeGenericHeaders(body, SECRET, { deliveryId: badDeliveryId });

    const res = await request.post(`/ingest/${SIM_SOURCE_SLUG}`).set(headers).send(body);
    expect(res.status).toBe(400);

    const stored = await db.collection('events').findOne({ eventId: badDeliveryId });
    expect(stored).toBeNull();
  });

  it('github: captured body with a new ID, more than 300s later: not stored again', async () => {
    const origId = `gh-orig-${Date.now()}`;
    const replayId = `gh-replay-late-${Date.now()}`;
    const body = JSON.stringify({ ref: 'refs/heads/main', head_commit: { id: `c-${Date.now()}` } });
    const bodyHash = crypto.createHash('sha256').update(body).digest('hex');

    const res1 = await request
      .post(`/ingest/${GH_SOURCE_SLUG}`)
      .set(makeGithubHeaders(body, SECRET, { deliveryId: origId }))
      .send(body);
    expect(res1.status).toBe(200);
    expect(res1.body.deduplicated).toBe(false);

    // Backdate stored event beyond the old 300s replay window
    await db.collection('events').updateOne(
      { sourceId: ghSourceId, eventId: origId },
      { $set: { receivedAt: new Date(Date.now() - 400_000) } }
    );

    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      const res2 = await request
        .post(`/ingest/${GH_SOURCE_SLUG}`)
        .set(makeGithubHeaders(body, SECRET, { deliveryId: replayId }))
        .send(body);

      expect(res2.status).toBe(200);
      expect(res2.body.ok).toBe(true);
      expect(res2.body.deduplicated).toBe(true);
      expect(warnSpy).toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }

    const totalWithBody = await db.collection('events').countDocuments({
      sourceId: ghSourceId,
      rawBodyHash: bodyHash,
    });
    expect(totalWithBody).toBe(1);
    expect(await db.collection('events').findOne({ eventId: replayId })).toBeNull();
    expect(queue.jobs.length).toBe(1);
  });

  it('github: covers legacy events stored without bodyDedupKey via rawBodyHash lookup', async () => {
    const legacyId = `gh-legacy-${Date.now()}`;
    const newId = `gh-legacy-replay-${Date.now()}`;
    const body = JSON.stringify({ ref: 'refs/heads/main', after: `legacy-${Date.now()}` });
    const rawBodyHash = crypto.createHash('sha256').update(body).digest('hex');

    await db.collection('events').insertOne({
      sourceId: ghSourceId,
      sourceSlug: GH_SOURCE_SLUG,
      eventId: legacyId,
      eventType: 'push',
      status: 'delivered',
      rawBodyHash,
      payload: JSON.parse(body),
      headers: {},
      deliveryAttempts: 1,
      receivedAt: new Date(Date.now() - 1_000_000),
    });

    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      const res = await request
        .post(`/ingest/${GH_SOURCE_SLUG}`)
        .set(makeGithubHeaders(body, SECRET, { deliveryId: newId }))
        .send(body);

      expect(res.status).toBe(200);
      expect(res.body.deduplicated).toBe(true);
      expect(warnSpy).toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }

    expect(await db.collection('events').countDocuments({ sourceId: ghSourceId, rawBodyHash })).toBe(1);
    expect(queue.jobs.length).toBe(0);
  });

  it('github: parallel requests with the same body: exactly one stored', async () => {
    const body = JSON.stringify({ ref: 'refs/heads/main', after: `parallel-${Date.now()}` });
    const rawBodyHash = crypto.createHash('sha256').update(body).digest('hex');

    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    let results;
    try {
      const promises = Array.from({ length: 10 }, (_, idx) =>
        request
          .post(`/ingest/${GH_SOURCE_SLUG}`)
          .set(makeGithubHeaders(body, SECRET, { deliveryId: `gh-par-${Date.now()}-${idx}` }))
          .send(body)
      );
      results = await Promise.all(promises);
    } finally {
      warnSpy.mockRestore();
    }

    expect(results.every((r) => r.status === 200 && r.body.ok === true)).toBe(true);
    const fresh = results.filter((r) => r.body.deduplicated === false);
    const dups = results.filter((r) => r.body.deduplicated === true);
    expect(fresh).toHaveLength(1);
    expect(dups).toHaveLength(9);

    const docs = await db.collection('events').find({ sourceId: ghSourceId, rawBodyHash }).toArray();
    expect(docs).toHaveLength(1);
    expect(docs[0].bodyDedupKey).toBe(rawBodyHash);
    expect(queue.jobs).toHaveLength(1);
  });

  it('github: redelivery with the same ID still returns deduplicated: true', async () => {
    const deliveryId = `gh-same-id-${Date.now()}`;
    const body = JSON.stringify({ ref: 'refs/heads/main', after: `same-${Date.now()}` });

    const res1 = await request
      .post(`/ingest/${GH_SOURCE_SLUG}`)
      .set(makeGithubHeaders(body, SECRET, { deliveryId }))
      .send(body);
    expect(res1.status).toBe(200);
    expect(res1.body.deduplicated).toBe(false);

    const res2 = await request
      .post(`/ingest/${GH_SOURCE_SLUG}`)
      .set(makeGithubHeaders(body, SECRET, { deliveryId }))
      .send(body);
    expect(res2.status).toBe(200);
    expect(res2.body.deduplicated).toBe(true);
    expect(await db.collection('events').countDocuments({ sourceId: ghSourceId, eventId: deliveryId })).toBe(1);
    expect(queue.jobs).toHaveLength(1);
  });
});

// ─── Placeholder "change-me" secret in production ────────────────────────────

describe('Placeholder "change-me" webhook secret handling', () => {
  const PLACEHOLDER_SECRET_VAR = 'TEST_CHANGEME_WEBHOOK_SECRET';
  const PLACEHOLDER_SLUG = 'test-changeme-secret';
  let prevSecretVal;

  function makeAppForEnv(nodeEnv) {
    const cfg = {
      PORT: 0,
      MONGODB_URI: process.env.MONGODB_URI,
      MAX_BODY_SIZE: 524288,
      TIMESTAMP_TOLERANCE_SECONDS: 300,
      INGEST_RATE_LIMIT_MAX: 1000,
      INGEST_RATE_LIMIT_WINDOW_MS: 60000,
      EVENT_TTL_DAYS: 14,
      LOG_LEVEL: 'silent',
      VERSION: '0.4.0',
    };
    if (nodeEnv !== undefined) {
      cfg.NODE_ENV = nodeEnv;
    }
    return supertest(createApp({ db, queue, config: cfg }));
  }

  beforeAll(async () => {
    prevSecretVal = process.env[PLACEHOLDER_SECRET_VAR];
    const now = new Date();
    await db.collection('sources').insertOne({
      slug: PLACEHOLDER_SLUG,
      name: 'Placeholder Secret Source',
      adapter: 'generic-hmac',
      secretEnvVar: PLACEHOLDER_SECRET_VAR,
      downstreamUrl: 'http://localhost:4001/receive',
      active: true,
      createdAt: now,
      updatedAt: now,
    });
  });

  afterEach(() => {
    if (prevSecretVal !== undefined) process.env[PLACEHOLDER_SECRET_VAR] = prevSecretVal;
    else delete process.env[PLACEHOLDER_SECRET_VAR];
    vi.restoreAllMocks();
  });

  it('rejects "change-me" webhook secret in production without logging var name or value', async () => {
    process.env[PLACEHOLDER_SECRET_VAR] = 'change-me';
    const body = JSON.stringify({ event: 'payment.created', orderId: 'cm-prod-1' });
    const headers = makeGenericHeaders(body, 'change-me');
    const errSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});

    const res = await makeAppForEnv('production')
      .post(`/ingest/${PLACEHOLDER_SLUG}`)
      .set(headers)
      .send(body);

    expect(res.status).toBe(500);
    expect(res.body.error).toBe('INTERNAL_ERROR');
    expect(JSON.stringify(res.body)).not.toContain(PLACEHOLDER_SECRET_VAR);
    expect(JSON.stringify(res.body)).not.toContain('change-me');
    expect(errSpy).toHaveBeenCalled();
    expect(JSON.stringify(errSpy.mock.calls)).not.toContain(PLACEHOLDER_SECRET_VAR);
    expect(JSON.stringify(errSpy.mock.calls)).not.toContain('change-me');
  });

  it('rejects "change-me" webhook secret when NODE_ENV is unset or misspelled', async () => {
    process.env[PLACEHOLDER_SECRET_VAR] = 'change-me';
    const prevNodeEnv = process.env.NODE_ENV;

    try {
      delete process.env.NODE_ENV;
      const body1 = JSON.stringify({ event: 'payment.created', orderId: 'cm-unset-1' });
      const resUnset = await makeAppForEnv(undefined)
        .post(`/ingest/${PLACEHOLDER_SLUG}`)
        .set(makeGenericHeaders(body1, 'change-me'))
        .send(body1);
      expect(resUnset.status).toBe(500);

      process.env.NODE_ENV = 'test';
      const body2 = JSON.stringify({ event: 'payment.created', orderId: 'cm-typo-1' });
      const resTypo = await makeAppForEnv('staging')
        .post(`/ingest/${PLACEHOLDER_SLUG}`)
        .set(makeGenericHeaders(body2, 'change-me'))
        .send(body2);
      expect(resTypo.status).toBe(500);
    } finally {
      if (prevNodeEnv !== undefined) process.env.NODE_ENV = prevNodeEnv;
      else delete process.env.NODE_ENV;
    }
  });

  it('accepts "change-me" webhook secret in development', async () => {
    process.env[PLACEHOLDER_SECRET_VAR] = 'change-me';
    const deliveryId = `cm-dev-${Date.now()}`;
    const body = JSON.stringify({ event: 'payment.created', orderId: 'cm-dev-1' });

    const res = await makeAppForEnv('development')
      .post(`/ingest/${PLACEHOLDER_SLUG}`)
      .set(makeGenericHeaders(body, 'change-me', { deliveryId }))
      .send(body);

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.eventId).toBe(deliveryId);
  });
});

// ─── Rate limits, trust proxy, IPv6 /64, and identifier bounds ────────────────

describe('Ingest rate limits, trust proxy, IPv6 /64, and identifier bounds', () => {
  function makeRateLimitApp(overrides = {}) {
    return supertest(
      createApp({
        db,
        queue,
        config: {
          PORT: 0,
          NODE_ENV: 'test',
          MONGODB_URI: process.env.MONGODB_URI,
          ADMIN_API_TOKEN: 'test-rate-limit-admin-token-24chars',
          MAX_BODY_SIZE: 524288,
          TIMESTAMP_TOLERANCE_SECONDS: 300,
          INGEST_RATE_LIMIT_MAX: 1000,
          INGEST_RATE_LIMIT_WINDOW_MS: 60000,
          EVENT_TTL_DAYS: 14,
          LOG_LEVEL: 'silent',
          VERSION: '0.4.0',
          ...overrides,
        },
      })
    );
  }

  it('rotating slugs from one IP gets 429 after INGEST_IP_RATE_LIMIT_MAX (default 5x per-source)', async () => {
    const client = makeRateLimitApp({ INGEST_RATE_LIMIT_MAX: 1 }); // default IP max = 5
    const body = JSON.stringify({ event: 'payment.created', orderId: 'slug-rot' });

    for (let i = 0; i < 5; i++) {
      const res = await client
        .post(`/ingest/nonexistent-slug-${i}`)
        .set('content-type', 'application/json')
        .send(body);
      expect(res.status).toBe(404);
    }

    const dbSpy = vi.spyOn(db, 'collection');
    const blocked = await client
      .post('/ingest/nonexistent-slug-5')
      .set('content-type', 'application/json')
      .send(body);
    expect(blocked.status).toBe(429);
    expect(blocked.body.error).toBe('RATE_LIMITED');
    expect(dbSpy).not.toHaveBeenCalled();
    dbSpy.mockRestore();
  });

  it('faked X-Forwarded-For does not change the limit key when TRUST_PROXY_HOPS is 0', async () => {
    const client = makeRateLimitApp({
      INGEST_RATE_LIMIT_MAX: 2,
      INGEST_IP_RATE_LIMIT_MAX: 100,
      TRUST_PROXY_HOPS: 0,
    });
    const body = JSON.stringify({ event: 'payment.created', orderId: 'xff-0' });

    const r1 = await client
      .post(`/ingest/${SIM_SOURCE_SLUG}`)
      .set('X-Forwarded-For', '198.51.100.1')
      .set(makeGenericHeaders(body, SECRET))
      .send(body);
    expect(r1.status).toBe(200);

    const r2 = await client
      .post(`/ingest/${SIM_SOURCE_SLUG}`)
      .set('X-Forwarded-For', '198.51.100.2')
      .set(makeGenericHeaders(body, SECRET))
      .send(body);
    expect(r2.status).toBe(200);

    const r3 = await client
      .post(`/ingest/${SIM_SOURCE_SLUG}`)
      .set('X-Forwarded-For', '198.51.100.3')
      .set(makeGenericHeaders(body, SECRET))
      .send(body);
    expect(r3.status).toBe(429);
    expect(r3.body.error).toBe('RATE_LIMITED');
  });

  it('uses X-Forwarded-For when TRUST_PROXY_HOPS is 1', async () => {
    const client = makeRateLimitApp({
      INGEST_RATE_LIMIT_MAX: 2,
      INGEST_IP_RATE_LIMIT_MAX: 100,
      TRUST_PROXY_HOPS: 1,
    });
    const body = JSON.stringify({ event: 'payment.created', orderId: 'xff-1' });

    for (let i = 0; i < 2; i++) {
      const ok = await client
        .post(`/ingest/${SIM_SOURCE_SLUG}`)
        .set('X-Forwarded-For', '198.51.100.10')
        .set(makeGenericHeaders(body, SECRET))
        .send(body);
      expect(ok.status).toBe(200);
    }

    const blockedSameIp = await client
      .post(`/ingest/${SIM_SOURCE_SLUG}`)
      .set('X-Forwarded-For', '198.51.100.10')
      .set(makeGenericHeaders(body, SECRET))
      .send(body);
    expect(blockedSameIp.status).toBe(429);

    const allowedOtherIp = await client
      .post(`/ingest/${SIM_SOURCE_SLUG}`)
      .set('X-Forwarded-For', '198.51.100.11')
      .set(makeGenericHeaders(body, SECRET))
      .send(body);
    expect(allowedOtherIp.status).toBe(200);
  });

  it('two IPv6 addresses in one /64 share a limit on /ingest', async () => {
    const client = makeRateLimitApp({
      INGEST_RATE_LIMIT_MAX: 2,
      INGEST_IP_RATE_LIMIT_MAX: 100,
      TRUST_PROXY_HOPS: 1,
    });
    const body = JSON.stringify({ event: 'payment.created', orderId: 'v6-limit' });

    const r1 = await client
      .post(`/ingest/${SIM_SOURCE_SLUG}`)
      .set('X-Forwarded-For', '2001:db8:abcd:0012::1')
      .set(makeGenericHeaders(body, SECRET))
      .send(body);
    expect(r1.status).toBe(200);

    const r2 = await client
      .post(`/ingest/${SIM_SOURCE_SLUG}`)
      .set('X-Forwarded-For', '2001:0db8:abcd:12:ffff:ffff:ffff:9999')
      .set(makeGenericHeaders(body, SECRET))
      .send(body);
    expect(r2.status).toBe(200);

    const r3 = await client
      .post(`/ingest/${SIM_SOURCE_SLUG}`)
      .set('X-Forwarded-For', '2001:db8:abcd:12::abcd')
      .set(makeGenericHeaders(body, SECRET))
      .send(body);
    expect(r3.status).toBe(429);
    expect(r3.body.error).toBe('RATE_LIMITED');

    const r4OtherSlash64 = await client
      .post(`/ingest/${SIM_SOURCE_SLUG}`)
      .set('X-Forwarded-For', '2001:db8:abcd:13::1')
      .set(makeGenericHeaders(body, SECRET))
      .send(body);
    expect(r4OtherSlash64.status).toBe(200);
  });

  it('enforces 128-char delivery ID bound for generic-hmac and 200-char bounds for eventType and github', async () => {
    const id128 = 'd'.repeat(128);
    const id129 = 'd'.repeat(129);
    const id200 = 'd'.repeat(200);
    const id201 = 'd'.repeat(201);
    const type200 = 'e'.repeat(200);
    const type201 = 'e'.repeat(201);

    // 1. generic-hmac: 129-char deliveryId -> 400 EVENT_ID_INVALID, no DB write
    const genBody = JSON.stringify({ event: 'payment.created', orderId: 'len-gen-1' });
    const genBadId = await request
      .post(`/ingest/${SIM_SOURCE_SLUG}`)
      .set(makeGenericHeaders(genBody, SECRET, { deliveryId: id129 }))
      .send(genBody);
    expect(genBadId.status).toBe(400);
    expect(genBadId.body.error).toBe('EVENT_ID_INVALID');
    expect(await db.collection('events').countDocuments({ eventId: id129 })).toBe(0);

    // 2. generic-hmac: 201-char eventType -> 400, no DB write
    const genBadTypeId = `gen-bad-type-${Date.now()}`;
    const genBadTypeBody = JSON.stringify({ event: type201, orderId: 'len-gen-2' });
    const genBadType = await request
      .post(`/ingest/${SIM_SOURCE_SLUG}`)
      .set(makeGenericHeaders(genBadTypeBody, SECRET, { deliveryId: genBadTypeId }))
      .send(genBadTypeBody);
    expect(genBadType.status).toBe(400);
    expect(await db.collection('events').countDocuments({ eventId: genBadTypeId })).toBe(0);

    // 3. generic-hmac: 128-char deliveryId + 200-char eventType -> 200
    const genOkId = `g-${id128.slice(2)}`;
    const genOkBody = JSON.stringify({ event: type200, orderId: 'len-gen-ok' });
    const genOk = await request
      .post(`/ingest/${SIM_SOURCE_SLUG}`)
      .set(makeGenericHeaders(genOkBody, SECRET, { deliveryId: genOkId }))
      .send(genOkBody);
    expect(genOk.status).toBe(200);
    expect(genOk.body.eventId).toBe(genOkId);
    expect(await db.collection('events').countDocuments({ eventId: genOkId })).toBe(1);

    // 4. github: 201-char deliveryId -> 400, no DB write
    const ghBodyBadId = JSON.stringify({ ref: 'refs/heads/len-bad-id', uniq: Date.now() });
    const ghBadId = await request
      .post(`/ingest/${GH_SOURCE_SLUG}`)
      .set(makeGithubHeaders(ghBodyBadId, SECRET, { deliveryId: id201 }))
      .send(ghBodyBadId);
    expect(ghBadId.status).toBe(400);
    expect(await db.collection('events').countDocuments({ eventId: id201 })).toBe(0);

    // 5. github: 201-char eventType -> 400, no DB write
    const ghBadTypeId = `gh-bad-type-${Date.now()}`;
    const ghBodyBadType = JSON.stringify({ ref: 'refs/heads/len-bad-type', uniq: Date.now() });
    const ghBadType = await request
      .post(`/ingest/${GH_SOURCE_SLUG}`)
      .set(makeGithubHeaders(ghBodyBadType, SECRET, { deliveryId: ghBadTypeId, eventType: type201 }))
      .send(ghBodyBadType);
    expect(ghBadType.status).toBe(400);
    expect(await db.collection('events').countDocuments({ eventId: ghBadTypeId })).toBe(0);

    // 6. github: 200-char deliveryId + 200-char eventType -> 200
    const ghOkId = `h-${id200.slice(2)}`;
    const ghOkBody = JSON.stringify({ ref: 'refs/heads/len-ok', uniq: Date.now() });
    const ghOk = await request
      .post(`/ingest/${GH_SOURCE_SLUG}`)
      .set(makeGithubHeaders(ghOkBody, SECRET, { deliveryId: ghOkId, eventType: type200 }))
      .send(ghOkBody);
    expect(ghOk.status).toBe(200);
    expect(ghOk.body.eventId).toBe(ghOkId);
    expect(await db.collection('events').countDocuments({ eventId: ghOkId })).toBe(1);
  });
});
