import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import supertest from 'supertest';
import crypto from 'node:crypto';
import { Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { connectDb, closeDb, createBullQueue, createIndexes, QUEUE_NAMES } from '@hookmend/common';
import { createApp } from '../../src/server.js';
import logger from '../../src/logger.js';

const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6379';
const QUEUE_PREFIX = `hm-api-qid-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const SECRET = 'queue-jobid-test-secret-12345';
const ADMIN_TOKEN = 'queue-jobid-admin-token-24ch';

async function canReachRedis(url) {
  const probe = new Redis(url, {
    connectTimeout: 1000,
    maxRetriesPerRequest: 1,
    retryStrategy: () => null,
    lazyConnect: true,
  });
  probe.on('error', () => {});
  try {
    await probe.connect();
    const pong = await probe.ping();
    return pong === 'PONG';
  } catch {
    return false;
  } finally {
    probe.disconnect();
  }
}

async function cleanupRedisPrefix(url, prefix) {
  const cleanup = new Redis(url, { maxRetriesPerRequest: 1, connectTimeout: 2000 });
  cleanup.on('error', () => {});
  try {
    let cursor = '0';
    do {
      const [nextCursor, keys] = await cleanup.scan(cursor, 'MATCH', `${prefix}:*`, 'COUNT', 200);
      cursor = nextCursor;
      if (keys.length > 0) {
        await cleanup.del(...keys);
      }
    } while (cursor !== '0');
  } finally {
    await cleanup.quit().catch(() => cleanup.disconnect());
  }
}

async function waitFor(predicate, timeoutMs = 2500, intervalMs = 50) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return false;
}

function signGenericHmac(secret, timestamp, deliveryId, rawBodyStr) {
  return 'sha256=' + crypto.createHmac('sha256', secret).update(`${timestamp}.${deliveryId}.${rawBodyStr}`).digest('hex');
}

function makeGenericHeaders(body, secret, deliveryId) {
  const ts = String(Date.now());
  return {
    'content-type': 'application/json',
    'x-gateway-signature': signGenericHmac(secret, ts, deliveryId, body),
    'x-gateway-timestamp': ts,
    'x-gateway-delivery-id': deliveryId,
  };
}

const redisReachable = await canReachRedis(REDIS_URL);
const skipRedisSuite = !redisReachable && process.env.CI !== 'true';

describe.skipIf(skipRedisSuite)('Queue job IDs with real BullMQ + Redis (API)', () => {
  let mongod;
  let mongoClient;
  let db;
  let queue;
  let app;
  let request;
  let sourceAId;
  let sourceBId;
  let sourceGhId;
  let prevSecret;

  beforeAll(async () => {
    if (!redisReachable) {
      throw new Error(`Redis is unreachable at ${REDIS_URL} with CI=${process.env.CI}`);
    }

    prevSecret = process.env.QID_TEST_SECRET;
    process.env.QID_TEST_SECRET = SECRET;

    mongod = await MongoMemoryServer.create();
    const uri = mongod.getUri() + 'hookmend_qid_api';
    mongoClient = await connectDb(uri);
    db = mongoClient.db();
    await createIndexes(db);

    const now = new Date();
    const srcA = await db.collection('sources').insertOne({
      slug: 'qid-src-a',
      name: 'QID Source A',
      adapter: 'generic-hmac',
      secretEnvVar: 'QID_TEST_SECRET',
      downstreamUrl: 'http://127.0.0.1:4001/receive',
      active: true,
      createdAt: now,
      updatedAt: now,
    });
    sourceAId = srcA.insertedId;

    const srcB = await db.collection('sources').insertOne({
      slug: 'qid-src-b',
      name: 'QID Source B',
      adapter: 'generic-hmac',
      secretEnvVar: 'QID_TEST_SECRET',
      downstreamUrl: 'http://127.0.0.1:4001/receive',
      active: true,
      createdAt: now,
      updatedAt: now,
    });
    sourceBId = srcB.insertedId;

    const srcGh = await db.collection('sources').insertOne({
      slug: 'qid-src-gh',
      name: 'QID Source GitHub',
      adapter: 'github',
      secretEnvVar: 'QID_TEST_SECRET',
      downstreamUrl: 'http://127.0.0.1:4001/receive',
      active: true,
      createdAt: now,
      updatedAt: now,
    });
    sourceGhId = srcGh.insertedId;

    queue = createBullQueue({
      redisUrl: REDIS_URL,
      prefix: QUEUE_PREFIX,
    });

    app = createApp({
      db,
      queue,
      config: {
        PORT: 0,
        NODE_ENV: 'test',
        MONGODB_URI: uri,
        REDIS_URL,
        QUEUE_PREFIX,
        ADMIN_API_TOKEN: ADMIN_TOKEN,
        MAX_BODY_SIZE: 524288,
        TIMESTAMP_TOLERANCE_SECONDS: 300,
        INGEST_RATE_LIMIT_MAX: 1000,
        INGEST_RATE_LIMIT_WINDOW_MS: 60000,
        EVENT_TTL_DAYS: 14,
        LOG_LEVEL: 'silent',
        VERSION: '0.4.0',
      },
    });
    request = supertest(app);
  }, 30000);

  afterAll(async () => {
    if (prevSecret !== undefined) process.env.QID_TEST_SECRET = prevSecret;
    else delete process.env.QID_TEST_SECRET;

    if (queue) await queue.close();
    if (redisReachable) await cleanupRedisPrefix(REDIS_URL, QUEUE_PREFIX);
    if (mongoClient) await closeDb();
    if (mongod) await mongod.stop();
  });

  beforeEach(async () => {
    await db.collection('events').deleteMany({});
    await db.collection('proposals').deleteMany({});
    const peQ = queue.getQueue(QUEUE_NAMES.PROCESS_EVENT);
    const adQ = queue.getQueue(QUEUE_NAMES.ANALYZE_DRIFT);
    await peQ.obliterate({ force: true });
    await adQ.obliterate({ force: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('two sources, same delivery ID: two jobs', async () => {
    const sharedDeliveryId = `shared-deliv-${Date.now()}`;
    const bodyA = JSON.stringify({ event: 'payment.created', source: 'a', orderId: 'ord-a' });
    const bodyB = JSON.stringify({ event: 'payment.created', source: 'b', orderId: 'ord-b' });

    const resA = await request
      .post('/ingest/qid-src-a')
      .set(makeGenericHeaders(bodyA, SECRET, sharedDeliveryId))
      .send(bodyA);
    expect(resA.status).toBe(200);
    expect(resA.body.deduplicated).toBe(false);

    const resB = await request
      .post('/ingest/qid-src-b')
      .set(makeGenericHeaders(bodyB, SECRET, sharedDeliveryId))
      .send(bodyB);
    expect(resB.status).toBe(200);
    expect(resB.body.deduplicated).toBe(false);

    const docA = await db.collection('events').findOne({ sourceId: sourceAId, eventId: sharedDeliveryId });
    const docB = await db.collection('events').findOne({ sourceId: sourceBId, eventId: sharedDeliveryId });
    expect(docA).not.toBeNull();
    expect(docB).not.toBeNull();

    const peQ = queue.getQueue(QUEUE_NAMES.PROCESS_EVENT);
    const jobs = await peQ.getJobs(['waiting', 'delayed', 'active', 'completed', 'failed']);
    expect(jobs).toHaveLength(2);
    expect(jobs.map((j) => j.id).sort()).toEqual([`${docA._id}_v0`, `${docB._id}_v0`].sort());
    expect(jobs.map((j) => j.data.sourceSlug).sort()).toEqual(['qid-src-a', 'qid-src-b']);
  }, 15000);

  it('delivery ID containing ":" is enqueued (github adapter)', async () => {
    const colonDeliveryId = `urn:vendor:evt:${Date.now()}`;
    const body = JSON.stringify({ ref: 'refs/heads/main', orderId: 'ord-colon' });
    const sig = 'sha256=' + crypto.createHmac('sha256', SECRET).update(Buffer.from(body)).digest('hex');
    const errSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});

    const res = await request
      .post('/ingest/qid-src-gh')
      .set({
        'content-type': 'application/json',
        'x-hub-signature-256': sig,
        'x-github-delivery': colonDeliveryId,
        'x-github-event': 'push',
      })
      .send(body);

    expect(res.status).toBe(200);
    expect(res.body.deduplicated).toBe(false);
    expect(errSpy).not.toHaveBeenCalled();

    const doc = await db.collection('events').findOne({ sourceId: sourceGhId, eventId: colonDeliveryId });
    expect(doc).not.toBeNull();

    const peQ = queue.getQueue(QUEUE_NAMES.PROCESS_EVENT);
    const jobs = await peQ.getJobs(['waiting', 'delayed', 'active', 'completed', 'failed']);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].id).toBe(`${doc._id}_v0`);
    expect(jobs[0].data.eventId).toBe(colonDeliveryId);
  }, 15000);

  it('reanalyze after a finished job with the old ID: the new job runs', async () => {
    const fp = `fp_reanalyze_${Date.now()}`;
    const now = new Date();

    await db.collection('events').insertOne({
      eventId: `evt_quar_${Date.now()}`,
      sourceId: sourceAId,
      eventType: 'payment.created',
      status: 'quarantined',
      driftFingerprint: fp,
      schemaVersion: 1,
      payload: { event: 'payment.created', amount: '99' },
      receivedAt: now,
      updatedAt: now,
    });

    await db.collection('proposals').insertOne({
      sourceId: sourceAId,
      eventType: 'payment.created',
      driftFingerprint: fp,
      status: 'rejected',
      createdAt: now,
      updatedAt: now,
    });

    const executedJobIds = [];
    const workerConn = new Redis(REDIS_URL, { maxRetriesPerRequest: null, connectTimeout: 3000 });
    const worker = new Worker(
      QUEUE_NAMES.ANALYZE_DRIFT,
      async (job) => {
        executedJobIds.push(job.id);
        return { ok: true };
      },
      { connection: workerConn, prefix: QUEUE_PREFIX }
    );

    try {
      await worker.waitUntilReady();

      // Pre-run and finish a job with the historical `drift_<fp>_a1` ID (retained in Redis by default)
      const oldJobId = `drift_${fp}_a1`;
      await queue.enqueue(
        QUEUE_NAMES.ANALYZE_DRIFT,
        'analyze-drift',
        {
          driftFingerprint: fp,
          sourceId: sourceAId.toString(),
          eventType: 'payment.created',
          triggerEventId: 'previous',
        },
        { jobId: oldJobId }
      );

      const firstRan = await waitFor(() => executedJobIds.length === 1);
      expect(firstRan).toBe(true);
      expect(executedJobIds[0]).toBe(oldJobId);

      // Now call POST /api/proposals/reanalyze — the new job must execute, not be ignored by BullMQ
      const res1 = await request
        .post('/api/proposals/reanalyze')
        .set('Authorization', `Bearer ${ADMIN_TOKEN}`)
        .send({
          sourceId: sourceAId.toString(),
          eventType: 'payment.created',
          driftFingerprint: fp,
        });

      expect(res1.status).toBe(202);
      expect(res1.body.ok).toBe(true);
      expect(res1.body.jobId).not.toBe(oldJobId);
      expect(res1.body.jobId).not.toContain(':');

      const secondRan = await waitFor(() => executedJobIds.length === 2);
      expect(secondRan).toBe(true);
      expect(executedJobIds[1]).toBe(res1.body.jobId);

      // Repeating manual reanalyze again must also run with another unique job ID
      const res2 = await request
        .post('/api/proposals/reanalyze')
        .set('Authorization', `Bearer ${ADMIN_TOKEN}`)
        .send({
          sourceId: sourceAId.toString(),
          eventType: 'payment.created',
          driftFingerprint: fp,
        });

      expect(res2.status).toBe(202);
      expect(res2.body.jobId).not.toBe(res1.body.jobId);
      const thirdRan = await waitFor(() => executedJobIds.length === 3);
      expect(thirdRan).toBe(true);
      expect(executedJobIds[2]).toBe(res2.body.jobId);
    } finally {
      await worker.close();
      await workerConn.quit().catch(() => workerConn.disconnect());
    }
  }, 15000);
});
