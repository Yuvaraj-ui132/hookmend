import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { MongoClient, ObjectId } from 'mongodb';
import { Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { createBullQueue, QUEUE_NAMES } from '@hookmend/common';
import { analyzeDrift } from '../src/analyze-drift/worker.js';
import { reconcileOnce } from '../src/reconcile.js';

const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6379';
const QUEUE_PREFIX = `hm-wrk-qid-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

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

async function waitFor(predicate, timeoutMs = 6000, intervalMs = 50) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return false;
}

const redisReachable = await canReachRedis(REDIS_URL);
const skipRedisSuite = !redisReachable && process.env.CI !== 'true';

describe.skipIf(skipRedisSuite)('Queue job IDs with real BullMQ + Redis (Worker)', () => {
  let mongod;
  let client;
  let db;
  let queue;

  beforeAll(async () => {
    if (!redisReachable) {
      throw new Error(`Redis is unreachable at ${REDIS_URL} with CI=${process.env.CI}`);
    }

    mongod = await MongoMemoryServer.create();
    client = new MongoClient(mongod.getUri());
    await client.connect();
    db = client.db('hookmend_qid_worker');

    queue = createBullQueue({
      redisUrl: REDIS_URL,
      prefix: QUEUE_PREFIX,
    });
  }, 30000);

  afterAll(async () => {
    if (queue) await queue.close();
    if (redisReachable) await cleanupRedisPrefix(REDIS_URL, QUEUE_PREFIX);
    if (client) await client.close();
    if (mongod) await mongod.stop();
  });

  beforeEach(async () => {
    await db.collection('events').deleteMany({});
    await db.collection('schemas').deleteMany({});
    await db.collection('proposals').deleteMany({});
    await db.collection('audit_log').deleteMany({});

    const peQ = queue.getQueue(QUEUE_NAMES.PROCESS_EVENT);
    await peQ.obliterate({ force: true });
  });

  it('stale-base requeue twice: a new job ID each time', async () => {
    const sourceId = new ObjectId();
    const driftFingerprint = 'fp_stale_twice';
    const eventType = 'payment.created';
    const now = new Date();

    const eventInsert = await db.collection('events').insertOne({
      eventId: `evt_stale_${Date.now()}`,
      sourceId,
      eventType,
      status: 'quarantined',
      driftFingerprint,
      schemaVersion: 1,
      requeueSeq: 0,
      payload: { event: eventType, orderId: 'ord-stale', amount: 100 },
      receivedAt: now,
      updatedAt: now,
    });
    const eventObjectId = eventInsert.insertedId;

    await db.collection('schemas').insertOne({
      sourceId,
      eventType,
      version: 2,
      active: true,
      schema: { type: 'object' },
      createdAt: now,
      updatedAt: now,
    });

    const executedJobIds = [];
    const workerConn = new Redis(REDIS_URL, { maxRetriesPerRequest: null, connectTimeout: 3000 });
    const worker = new Worker(
      QUEUE_NAMES.PROCESS_EVENT,
      async (job) => {
        executedJobIds.push(job.id);
        return { ok: true };
      },
      { connection: workerConn, prefix: QUEUE_PREFIX }
    );

    const silentLogger = { info: () => {}, warn: () => {}, error: () => {} };

    try {
      await worker.waitUntilReady();

      // 1st stale base: event at v1 while active schema is v2
      const res1 = await analyzeDrift({
        job: {
          id: 'drift-job-1',
          data: { driftFingerprint, sourceId: sourceId.toString(), eventType, triggerEventId: 't1' },
        },
        db,
        deps: { queue, aiClient: null, logger: silentLogger, config: { ENABLE_AI: false } },
      });
      expect(res1.status).toBe('stale_base_requeued');

      const afterFirst = await db.collection('events').findOne({ _id: eventObjectId });
      expect(afterFirst.status).toBe('requeue_pending');
      expect(afterFirst.requeueSeq).toBe(1);
      expect(afterFirst.statusChangedAt).toBeInstanceOf(Date);

      await reconcileOnce({
        db,
        queue,
        now: () => new Date(),
        config: { RECONCILE_MIN_AGE_MS: 60000, RECONCILE_BATCH: 100, STALE_JOB_THRESHOLD_MS: 300000 },
        logger: silentLogger,
      });

      expect(await waitFor(() => executedJobIds.length === 1)).toBe(true);
      expect(executedJobIds[0]).toBe(`${eventObjectId}_rq1`);

      // Simulate event quarantined again at v2 while active schema progresses to v3
      await db.collection('schemas').updateOne(
        { sourceId, eventType, active: true },
        { $set: { version: 3, updatedAt: new Date() } }
      );
      await db.collection('events').updateOne(
        { _id: eventObjectId },
        { $set: { status: 'quarantined', schemaVersion: 2, updatedAt: new Date() } }
      );

      // 2nd stale base: event at v2 while active schema is v3
      const res2 = await analyzeDrift({
        job: {
          id: 'drift-job-2',
          data: { driftFingerprint, sourceId: sourceId.toString(), eventType, triggerEventId: 't2' },
        },
        db,
        deps: { queue, aiClient: null, logger: silentLogger, config: { ENABLE_AI: false } },
      });
      expect(res2.status).toBe('stale_base_requeued');

      const afterSecond = await db.collection('events').findOne({ _id: eventObjectId });
      expect(afterSecond.status).toBe('requeue_pending');
      expect(afterSecond.requeueSeq).toBe(2);
      expect(afterSecond.statusChangedAt).toBeInstanceOf(Date);
      expect(afterSecond.statusChangedAt.getTime()).toBeGreaterThanOrEqual(afterFirst.statusChangedAt.getTime());

      await reconcileOnce({
        db,
        queue,
        now: () => new Date(),
        config: { RECONCILE_MIN_AGE_MS: 60000, RECONCILE_BATCH: 100, STALE_JOB_THRESHOLD_MS: 300000 },
        logger: silentLogger,
      });

      expect(await waitFor(() => executedJobIds.length === 2)).toBe(true);
      expect(executedJobIds[1]).toBe(`${eventObjectId}_rq2`);
      expect(new Set(executedJobIds).size).toBe(2);
    } finally {
      await worker.close();
      await workerConn.quit().catch(() => workerConn.disconnect());
    }
  }, 15000);
});
