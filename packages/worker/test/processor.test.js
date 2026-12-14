import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { MongoClient, ObjectId } from 'mongodb';
import { UnrecoverableError } from 'bullmq';
import { processEvent } from '../src/processor.js';

describe('processEvent', () => {
  let mongod;
  let client;
  let db;

  const sourceId = new ObjectId();
  const source = {
    _id: sourceId,
    slug: 'sim-payments',
    name: 'Payment Simulator',
    adapter: 'generic-hmac',
    secretEnvVar: 'SIM_WEBHOOK_SECRET',
    downstreamUrl: 'http://downstream.test/webhook',
    active: true,
  };

  const schemaDoc = {
    _id: new ObjectId(),
    sourceId,
    eventType: 'payment.created',
    version: 1,
    active: true,
    schema: {
      type: 'object',
      required: ['event', 'amount', 'orderId'],
      properties: {
        event: { type: 'string' },
        amount: { type: 'number' },
        orderId: { type: 'string' },
      },
      additionalProperties: false,
    },
  };

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    client = new MongoClient(mongod.getUri());
    await client.connect();
    db = client.db();
  });

  afterAll(async () => {
    await client?.close();
    await mongod?.stop();
  });

  beforeEach(async () => {
    await db.collection('sources').deleteMany({});
    await db.collection('events').deleteMany({});
    await db.collection('schemas').deleteMany({});
    await db.collection('audit_log').deleteMany({});

    await db.collection('sources').insertOne(source);
    await db.collection('schemas').insertOne(schemaDoc);
  });

  it('marks event delivered when schema valid and downstream returns 200', async () => {
    const eventId = 'evt_valid_1';
    const insertRes = await db.collection('events').insertOne({
      sourceId,
      sourceSlug: 'sim-payments',
      eventId,
      eventType: 'payment.created',
      status: 'received',
      rawBodyHash: 'hash1',
      payload: { event: 'payment.created', amount: 100, orderId: 'ord-1' },
      headers: {},
      deliveryAttempts: 0,
      receivedAt: new Date(),
      updatedAt: new Date(),
    });

    const fakeFetch = vi.fn().mockResolvedValue({ status: 200 });
    const fakeQueue = { enqueue: vi.fn().mockResolvedValue({ id: 'job_1' }) };
    const fakeLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    const job = {
      id: `${eventId}_v0`,
      data: { eventObjectId: insertRes.insertedId.toString(), eventId },
      opts: { attempts: 3 },
      attemptsMade: 0,
    };

    await processEvent({
      job,
      db,
      deps: {
        fetch: fakeFetch,
        queue: fakeQueue,
        logger: fakeLogger,
        config: { EVENT_TTL_DAYS: 14, DOWNSTREAM_TIMEOUT_MS: 5000 },
      },
    });

    const updated = await db.collection('events').findOne({ _id: insertRes.insertedId });
    expect(updated.status).toBe('delivered');
    expect(updated.validated).toBe(true);
    expect(updated.schemaVersion).toBe(1);
    expect(updated.downstreamStatus).toBe(200);
    expect(updated.expireAt).toBeInstanceOf(Date);

    const audit = await db.collection('audit_log').findOne({ entityId: insertRes.insertedId });
    expect(audit).not.toBeNull();
    expect(audit.action).toBe('event.delivered');
  });

  it('quarantines event when payload violates schema, computes driftFingerprint and enqueues analyze-drift', async () => {
    const eventId = 'evt_drift_1';
    const insertRes = await db.collection('events').insertOne({
      sourceId,
      sourceSlug: 'sim-payments',
      eventId,
      eventType: 'payment.created',
      status: 'received',
      rawBodyHash: 'hash2',
      payload: { event: 'payment.created', amount: '100', orderId: 'ord-1', currency: 'INR' }, // amount is string, currency added
      headers: {},
      deliveryAttempts: 0,
      receivedAt: new Date(),
      updatedAt: new Date(),
    });

    const fakeFetch = vi.fn();
    const fakeQueue = { enqueue: vi.fn().mockResolvedValue({ id: 'job_drift_1' }) };
    const fakeLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    const job = {
      id: `${eventId}_v0`,
      data: { eventObjectId: insertRes.insertedId.toString(), eventId },
      opts: { attempts: 3 },
      attemptsMade: 0,
    };

    await processEvent({
      job,
      db,
      deps: {
        fetch: fakeFetch,
        queue: fakeQueue,
        logger: fakeLogger,
        config: { EVENT_TTL_DAYS: 14, DOWNSTREAM_TIMEOUT_MS: 5000 },
      },
    });

    expect(fakeFetch).not.toHaveBeenCalled();

    const updated = await db.collection('events').findOne({ _id: insertRes.insertedId });
    expect(updated.status).toBe('quarantined');
    expect(updated.driftFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(updated.quarantinedAt).toBeInstanceOf(Date);
    expect(updated.expireAt).toBeUndefined(); // Never expires while quarantined
    expect(updated.validationErrors.length).toBeGreaterThan(0);

    // Enqueued analyze-drift
    expect(fakeQueue.enqueue).toHaveBeenCalledWith(
      'analyze-drift',
      'analyze-drift',
      expect.objectContaining({
        driftFingerprint: updated.driftFingerprint,
        sourceId: sourceId.toString(),
        eventType: 'payment.created',
      }),
      expect.any(Object)
    );

    const audit = await db.collection('audit_log').findOne({ entityId: insertRes.insertedId });
    expect(audit.action).toBe('event.quarantined');
  });

  it('sets status failed and throws on retryable downstream failure when attempts remain', async () => {
    const eventId = 'evt_fail_503';
    const insertRes = await db.collection('events').insertOne({
      sourceId,
      sourceSlug: 'sim-payments',
      eventId,
      eventType: 'payment.created',
      status: 'received',
      rawBodyHash: 'hash3',
      payload: { event: 'payment.created', amount: 100, orderId: 'ord-1' },
      headers: {},
      deliveryAttempts: 0,
      receivedAt: new Date(),
      updatedAt: new Date(),
    });

    const fakeFetch = vi.fn().mockResolvedValue({ status: 503 });
    const fakeQueue = { enqueue: vi.fn() };
    const fakeLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    const job = {
      id: `${eventId}_v0`,
      data: { eventObjectId: insertRes.insertedId.toString(), eventId },
      opts: { attempts: 3 },
      attemptsMade: 0, // first attempt
    };

    await expect(
      processEvent({
        job,
        db,
        deps: {
          fetch: fakeFetch,
          queue: fakeQueue,
          logger: fakeLogger,
          config: { EVENT_TTL_DAYS: 14, DOWNSTREAM_TIMEOUT_MS: 5000 },
        },
      })
    ).rejects.toThrow();

    const updated = await db.collection('events').findOne({ _id: insertRes.insertedId });
    expect(updated.status).toBe('failed');
    expect(updated.deliveryAttempts).toBe(1);
    expect(updated.downstreamStatus).toBe(503);
    expect(updated.lastError).toBeDefined();
    expect(updated.expireAt).toBeUndefined();
  });

  it('marks event dead and sets expireAt on last attempt or non-retryable 4xx', async () => {
    const eventId = 'evt_fail_400';
    const insertRes = await db.collection('events').insertOne({
      sourceId,
      sourceSlug: 'sim-payments',
      eventId,
      eventType: 'payment.created',
      status: 'received',
      rawBodyHash: 'hash4',
      payload: { event: 'payment.created', amount: 100, orderId: 'ord-1' },
      headers: {},
      deliveryAttempts: 0,
      receivedAt: new Date(),
      updatedAt: new Date(),
    });

    const fakeFetch = vi.fn().mockResolvedValue({ status: 400 }); // non-retryable
    const fakeQueue = { enqueue: vi.fn() };
    const fakeLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    const job = {
      id: `${eventId}_v0`,
      data: { eventObjectId: insertRes.insertedId.toString(), eventId },
      opts: { attempts: 3 },
      attemptsMade: 0,
    };

    await expect(
      processEvent({
        job,
        db,
        deps: {
          fetch: fakeFetch,
          queue: fakeQueue,
          logger: fakeLogger,
          config: { EVENT_TTL_DAYS: 14, DOWNSTREAM_TIMEOUT_MS: 5000 },
        },
      })
    ).rejects.toThrow(); // throws UnrecoverableError

    const updated = await db.collection('events').findOne({ _id: insertRes.insertedId });
    expect(updated.status).toBe('dead');
    expect(updated.downstreamStatus).toBe(400);
    expect(updated.expireAt).toBeInstanceOf(Date);

    const audit = await db.collection('audit_log').findOne({ entityId: insertRes.insertedId });
    expect(audit.action).toBe('event.dead');
  });

  it('skips event if already in delivered, dead, or quarantined state', async () => {
    const eventId = 'evt_already_delivered';
    const insertRes = await db.collection('events').insertOne({
      sourceId,
      sourceSlug: 'sim-payments',
      eventId,
      eventType: 'payment.created',
      status: 'delivered',
      rawBodyHash: 'hash5',
      payload: { event: 'payment.created', amount: 100, orderId: 'ord-1' },
      headers: {},
      deliveryAttempts: 1,
      receivedAt: new Date(),
      updatedAt: new Date(),
    });

    const fakeFetch = vi.fn();
    const fakeQueue = { enqueue: vi.fn() };
    const fakeLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    const job = {
      id: `${eventId}_v0`,
      data: { eventObjectId: insertRes.insertedId.toString(), eventId },
      opts: { attempts: 3 },
      attemptsMade: 1,
    };

    await processEvent({
      job,
      db,
      deps: {
        fetch: fakeFetch,
        queue: fakeQueue,
        logger: fakeLogger,
        config: { EVENT_TTL_DAYS: 14, DOWNSTREAM_TIMEOUT_MS: 5000 },
      },
    });

    expect(fakeFetch).not.toHaveBeenCalled();
  });

  it('delivers without validation and sets validated:false when no active schema exists', async () => {
    const eventId = 'evt_no_schema';
    const insertRes = await db.collection('events').insertOne({
      sourceId,
      sourceSlug: 'sim-payments',
      eventId,
      eventType: 'unknown.event',
      status: 'received',
      rawBodyHash: 'hash6',
      payload: { any: 'data' },
      headers: {},
      deliveryAttempts: 0,
      receivedAt: new Date(),
      updatedAt: new Date(),
    });

    const fakeFetch = vi.fn().mockResolvedValue({ status: 200 });
    const fakeQueue = { enqueue: vi.fn() };
    const fakeLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    const job = {
      id: `${eventId}_v0`,
      data: { eventObjectId: insertRes.insertedId.toString(), eventId },
      opts: { attempts: 3 },
      attemptsMade: 0,
    };

    await processEvent({
      job,
      db,
      deps: {
        fetch: fakeFetch,
        queue: fakeQueue,
        logger: fakeLogger,
        config: { EVENT_TTL_DAYS: 14, DOWNSTREAM_TIMEOUT_MS: 5000 },
      },
    });

    const updated = await db.collection('events').findOne({ _id: insertRes.insertedId });
    expect(updated.status).toBe('delivered');
    expect(updated.validated).toBe(false);
    expect(updated.schemaVersion).toBeNull();
    expect(fakeLogger.warn).toHaveBeenCalled();
  });

  it('sets status failed and throws for retry when fetch throws on non-last attempt', async () => {
    const eventId = 'evt_fetch_err_retry';
    const insertRes = await db.collection('events').insertOne({
      sourceId,
      sourceSlug: 'sim-payments',
      eventId,
      eventType: 'payment.created',
      status: 'received',
      rawBodyHash: 'hash_err_1',
      payload: { event: 'payment.created', amount: 100, orderId: 'ord-1' },
      headers: {},
      deliveryAttempts: 0,
      receivedAt: new Date(),
      updatedAt: new Date(),
    });

    const netErr = new TypeError('fetch failed');
    netErr.cause = { code: 'ECONNREFUSED' };
    const fakeFetch = vi.fn().mockRejectedValue(netErr);
    const fakeQueue = { enqueue: vi.fn() };
    const fakeLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    const job = {
      id: `${eventId}_v0`,
      data: { eventObjectId: insertRes.insertedId.toString(), eventId },
      opts: { attempts: 3 },
      attemptsMade: 0, // 1st attempt out of 3
    };

    await expect(
      processEvent({
        job,
        db,
        deps: {
          fetch: fakeFetch,
          queue: fakeQueue,
          logger: fakeLogger,
          config: { EVENT_TTL_DAYS: 14, DOWNSTREAM_TIMEOUT_MS: 5000 },
        },
      })
    ).rejects.toThrow();

    const updated = await db.collection('events').findOne({ _id: insertRes.insertedId });
    expect(updated.status).toBe('failed');
    expect(updated.deliveryAttempts).toBe(1);
    expect(updated.lastError.code).toBe('ECONNREFUSED');
    expect(updated.expireAt).toBeUndefined();
  });

  it('sets status dead and sets expireAt when fetch throws on last attempt', async () => {
    const eventId = 'evt_fetch_err_dead';
    const insertRes = await db.collection('events').insertOne({
      sourceId,
      sourceSlug: 'sim-payments',
      eventId,
      eventType: 'payment.created',
      status: 'failed',
      rawBodyHash: 'hash_err_2',
      payload: { event: 'payment.created', amount: 100, orderId: 'ord-1' },
      headers: {},
      deliveryAttempts: 2,
      receivedAt: new Date(),
      updatedAt: new Date(),
    });

    const netErr = new TypeError('fetch failed');
    netErr.cause = { code: 'ETIMEDOUT' };
    const fakeFetch = vi.fn().mockRejectedValue(netErr);
    const fakeQueue = { enqueue: vi.fn() };
    const fakeLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    const job = {
      id: `${eventId}_v0`,
      data: { eventObjectId: insertRes.insertedId.toString(), eventId },
      opts: { attempts: 3 },
      attemptsMade: 2, // 3rd attempt out of 3
    };

    await expect(
      processEvent({
        job,
        db,
        deps: {
          fetch: fakeFetch,
          queue: fakeQueue,
          logger: fakeLogger,
          config: { EVENT_TTL_DAYS: 14, DOWNSTREAM_TIMEOUT_MS: 5000 },
        },
      })
    ).rejects.toThrow();

    const updated = await db.collection('events').findOne({ _id: insertRes.insertedId });
    expect(updated.status).toBe('dead');
    expect(updated.deliveryAttempts).toBe(3);
    expect(updated.lastError.code).toBe('ETIMEDOUT');
    expect(updated.expireAt).toBeInstanceOf(Date);

    const audit = await db.collection('audit_log').findOne({
      entityId: insertRes.insertedId,
      action: 'event.dead',
    });
    expect(audit).not.toBeNull();
    expect(audit.detail.reason).toBe('attempts_exhausted');
  });

  it('sets status dead immediately without retrying when delivery fails with DOWNSTREAM_BLOCKED', async () => {
    const eventId = 'evt_blocked_dead';
    const insertRes = await db.collection('events').insertOne({
      sourceId,
      sourceSlug: 'sim-payments',
      eventId,
      eventType: 'payment.created',
      status: 'received',
      rawBodyHash: 'hash_blocked',
      payload: { event: 'payment.created', amount: 100, orderId: 'ord-1' },
      headers: {},
      deliveryAttempts: 0,
      receivedAt: new Date(),
      updatedAt: new Date(),
    });

    const blockErr = new Error('Delivery blocked: downstream address is forbidden');
    blockErr.code = 'DOWNSTREAM_BLOCKED';
    blockErr.retryable = false;

    const fakeFetch = vi.fn().mockRejectedValue(blockErr);
    const fakeQueue = { enqueue: vi.fn() };
    const fakeLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    const job = {
      id: `${eventId}_v0`,
      data: { eventObjectId: insertRes.insertedId.toString(), eventId },
      opts: { attempts: 5 },
      attemptsMade: 0, // First attempt
    };

    await expect(
      processEvent({
        job,
        db,
        deps: {
          fetch: fakeFetch,
          queue: fakeQueue,
          logger: fakeLogger,
          config: { EVENT_TTL_DAYS: 14, DOWNSTREAM_TIMEOUT_MS: 5000 },
        },
      })
    ).rejects.toThrow();

    const updated = await db.collection('events').findOne({ _id: insertRes.insertedId });
    expect(updated.status).toBe('dead');
    expect(updated.deliveryAttempts).toBe(1);
    expect(updated.lastError.code).toBe('DOWNSTREAM_BLOCKED');
    expect(updated.lastError.message).not.toContain('http');
    expect(updated.expireAt).toBeInstanceOf(Date);
  });

  it('sets status dead immediately without retrying when delivery fails with DOWNSTREAM_REDIRECT', async () => {
    const eventId = 'evt_redirect_dead';
    const insertRes = await db.collection('events').insertOne({
      sourceId,
      sourceSlug: 'sim-payments',
      eventId,
      eventType: 'payment.created',
      status: 'received',
      rawBodyHash: 'hash_redirect',
      payload: { event: 'payment.created', amount: 100, orderId: 'ord-1' },
      headers: {},
      deliveryAttempts: 0,
      receivedAt: new Date(),
      updatedAt: new Date(),
    });

    const redirectErr = new Error('Redirects are not allowed');
    redirectErr.code = 'DOWNSTREAM_REDIRECT';
    redirectErr.retryable = false;

    const fakeFetch = vi.fn().mockRejectedValue(redirectErr);
    const fakeQueue = { enqueue: vi.fn() };
    const fakeLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    const job = {
      id: `${eventId}_v0`,
      data: { eventObjectId: insertRes.insertedId.toString(), eventId },
      opts: { attempts: 5 },
      attemptsMade: 0,
    };

    await expect(
      processEvent({
        job,
        db,
        deps: {
          fetch: fakeFetch,
          queue: fakeQueue,
          logger: fakeLogger,
          config: { EVENT_TTL_DAYS: 14, DOWNSTREAM_TIMEOUT_MS: 5000 },
        },
      })
    ).rejects.toThrow();

    const updated = await db.collection('events').findOne({ _id: insertRes.insertedId });
    expect(updated.status).toBe('dead');
    expect(updated.deliveryAttempts).toBe(1);
    expect(updated.lastError.code).toBe('DOWNSTREAM_REDIRECT');
    expect(updated.expireAt).toBeInstanceOf(Date);
  });

  it('prevents double downstream delivery under concurrent workers via atomic findOneAndUpdate claim', async () => {
    const eventId = 'evt_concurrent_claim';
    const insertRes = await db.collection('events').insertOne({
      sourceId,
      sourceSlug: 'sim-payments',
      eventId,
      eventType: 'payment.created',
      status: 'received',
      rawBodyHash: 'hash_conc_claim',
      payload: { event: 'payment.created', amount: 100, orderId: 'ord-conc' },
      headers: {},
      deliveryAttempts: 0,
      receivedAt: new Date(),
      updatedAt: new Date(),
    });

    const fakeFetch = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      return { status: 200 };
    });
    const fakeQueue = { enqueue: vi.fn() };
    const fakeLogger1 = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const fakeLogger2 = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    const job1 = {
      id: `${eventId}_v0_w1`,
      data: { eventObjectId: insertRes.insertedId.toString(), eventId },
      opts: { attempts: 3 },
      attemptsMade: 0,
    };
    const job2 = {
      id: `${eventId}_v0_w2`,
      data: { eventObjectId: insertRes.insertedId.toString(), eventId },
      opts: { attempts: 3 },
      attemptsMade: 0,
    };

    await Promise.all([
      processEvent({
        job: job1,
        db,
        deps: {
          fetch: fakeFetch,
          queue: fakeQueue,
          logger: fakeLogger1,
          config: { EVENT_TTL_DAYS: 14, DOWNSTREAM_TIMEOUT_MS: 5000 },
        },
      }),
      processEvent({
        job: job2,
        db,
        deps: {
          fetch: fakeFetch,
          queue: fakeQueue,
          logger: fakeLogger2,
          config: { EVENT_TTL_DAYS: 14, DOWNSTREAM_TIMEOUT_MS: 5000 },
        },
      }),
    ]);

    expect(fakeFetch).toHaveBeenCalledTimes(1);
    const updated = await db.collection('events').findOne({ _id: insertRes.insertedId });
    expect(updated.status).toBe('delivered');
    expect(updated.claimId).toBeTruthy();
    expect(updated.claimedAt).toBeInstanceOf(Date);
    expect(fakeLogger1.warn.mock.calls.length + fakeLogger2.warn.mock.calls.length).toBe(1);
  });

  it('releases claim to failed on error after claim, then retry delivers event once', async () => {
    const eventId = 'evt_err_after_claim_retry';
    const initialTime = new Date('2026-01-01T00:00:00.000Z');
    const insertRes = await db.collection('events').insertOne({
      sourceId,
      sourceSlug: 'sim-payments',
      eventId,
      eventType: 'payment.created',
      status: 'received',
      rawBodyHash: 'hash_err_retry',
      payload: { event: 'payment.created', amount: 100, orderId: 'ord-retry' },
      headers: {},
      deliveryAttempts: 0,
      receivedAt: initialTime,
      updatedAt: initialTime,
    });

    const schemasCol = db.collection('schemas');
    const flakyDb = {
      collection(name) {
        const col = db.collection(name);
        if (name !== 'schemas') {
          return col;
        }
        return new Proxy(col, {
          get(target, prop) {
            if (prop === 'findOne') {
              return async () => {
                throw new Error('Temporary DB error after claim');
              };
            }
            const val = Reflect.get(target, prop, target);
            return typeof val === 'function' ? val.bind(target) : val;
          },
        });
      },
    };
    expect(schemasCol).toBeDefined();

    const fakeFetch = vi.fn().mockResolvedValue({ status: 200 });
    const fakeQueue = { enqueue: vi.fn() };
    const fakeLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    const attempt1Job = {
      id: `${eventId}_v0`,
      data: { eventObjectId: insertRes.insertedId.toString(), eventId },
      opts: { attempts: 3 },
      attemptsMade: 0,
    };

    await expect(
      processEvent({
        job: attempt1Job,
        db: flakyDb,
        deps: {
          fetch: fakeFetch,
          queue: fakeQueue,
          logger: fakeLogger,
          config: { EVENT_TTL_DAYS: 14, DOWNSTREAM_TIMEOUT_MS: 5000 },
        },
      })
    ).rejects.toThrow('Temporary DB error after claim');

    const afterFailure = await db.collection('events').findOne({ _id: insertRes.insertedId });
    expect(afterFailure.status).toBe('failed');
    expect(afterFailure.lastError?.message).toContain('Temporary DB error after claim');
    expect(afterFailure.statusChangedAt).toBeInstanceOf(Date);
    expect(afterFailure.updatedAt.getTime()).toBeGreaterThan(initialTime.getTime());
    expect(fakeFetch).not.toHaveBeenCalled();

    const attempt2Job = {
      ...attempt1Job,
      attemptsMade: 1,
    };

    await processEvent({
      job: attempt2Job,
      db,
      deps: {
        fetch: fakeFetch,
        queue: fakeQueue,
        logger: fakeLogger,
        config: { EVENT_TTL_DAYS: 14, DOWNSTREAM_TIMEOUT_MS: 5000 },
      },
    });

    expect(fakeFetch).toHaveBeenCalledTimes(1);
    const afterRetry = await db.collection('events').findOne({ _id: insertRes.insertedId });
    expect(afterRetry.status).toBe('delivered');
  });

  it('does not leave event in processing when error happens on every attempt', async () => {
    const eventId = 'evt_err_every_attempt';
    const insertRes = await db.collection('events').insertOne({
      sourceId,
      sourceSlug: 'sim-payments',
      eventId,
      eventType: 'payment.created',
      status: 'received',
      rawBodyHash: 'hash_err_all',
      payload: { event: 'payment.created', amount: 100, orderId: 'ord-all' },
      headers: {},
      deliveryAttempts: 0,
      receivedAt: new Date(),
      updatedAt: new Date(),
    });

    const failingDb = {
      collection(name) {
        const col = db.collection(name);
        if (name !== 'schemas') {
          return col;
        }
        return new Proxy(col, {
          get(target, prop) {
            if (prop === 'findOne') {
              return async () => {
                throw new Error('Persistent schema lookup failure');
              };
            }
            const val = Reflect.get(target, prop, target);
            return typeof val === 'function' ? val.bind(target) : val;
          },
        });
      },
    };

    const fakeFetch = vi.fn();
    const fakeQueue = { enqueue: vi.fn() };
    const fakeLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    for (let attemptsMade = 0; attemptsMade < 3; attemptsMade++) {
      await expect(
        processEvent({
          job: {
            id: `${eventId}_v0`,
            data: { eventObjectId: insertRes.insertedId.toString(), eventId },
            opts: { attempts: 3 },
            attemptsMade,
          },
          db: failingDb,
          deps: {
            fetch: fakeFetch,
            queue: fakeQueue,
            logger: fakeLogger,
            config: { EVENT_TTL_DAYS: 14, DOWNSTREAM_TIMEOUT_MS: 5000 },
          },
        })
      ).rejects.toThrow('Persistent schema lookup failure');

      const doc = await db.collection('events').findOne({ _id: insertRes.insertedId });
      expect(doc.status).not.toBe('processing');
      expect(doc.status).toBe('failed');
      expect(doc.lastError?.message).toContain('Persistent schema lookup failure');
    }

    expect(fakeFetch).not.toHaveBeenCalled();
  });

  it('marks event dead with expireAt and audit log when source is not found', async () => {
    const eventId = 'evt_missing_source';
    const missingSourceId = new ObjectId();
    const insertRes = await db.collection('events').insertOne({
      sourceId: missingSourceId,
      sourceSlug: 'missing-source',
      eventId,
      eventType: 'payment.created',
      status: 'received',
      rawBodyHash: 'hash_missing_src',
      payload: { event: 'payment.created', amount: 100, orderId: 'ord-nosrc' },
      headers: {},
      deliveryAttempts: 0,
      receivedAt: new Date(),
      updatedAt: new Date(),
    });

    const fakeFetch = vi.fn();
    const fakeQueue = { enqueue: vi.fn() };
    const fakeLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    await expect(
      processEvent({
        job: {
          id: `${eventId}_v0`,
          data: { eventObjectId: insertRes.insertedId.toString(), eventId },
          opts: { attempts: 5 },
          attemptsMade: 0,
        },
        db,
        deps: {
          fetch: fakeFetch,
          queue: fakeQueue,
          logger: fakeLogger,
          config: { EVENT_TTL_DAYS: 14, DOWNSTREAM_TIMEOUT_MS: 5000 },
        },
      })
    ).rejects.toThrow(UnrecoverableError);

    expect(fakeFetch).not.toHaveBeenCalled();

    const updated = await db.collection('events').findOne({ _id: insertRes.insertedId });
    expect(updated.status).toBe('dead');
    expect(updated.expireAt).toBeInstanceOf(Date);
    expect(updated.lastError?.message).toContain('Source not found');

    const audit = await db.collection('audit_log').findOne({
      entityId: insertRes.insertedId,
      action: 'event.dead',
    });
    expect(audit).not.toBeNull();
  });

  it('keeps status delivered when an error is thrown after status became delivered', async () => {
    const eventId = 'evt_err_after_delivered';
    const insertRes = await db.collection('events').insertOne({
      sourceId,
      sourceSlug: 'sim-payments',
      eventId,
      eventType: 'payment.created',
      status: 'received',
      rawBodyHash: 'hash_err_deliv',
      payload: { event: 'payment.created', amount: 100, orderId: 'ord-deliv' },
      headers: {},
      deliveryAttempts: 0,
      receivedAt: new Date(),
      updatedAt: new Date(),
    });

    const dbWithFailingAudit = {
      collection(name) {
        const col = db.collection(name);
        if (name !== 'audit_log') {
          return col;
        }
        return new Proxy(col, {
          get(target, prop) {
            if (prop === 'insertOne') {
              return async () => {
                throw new Error('Audit write failed after delivery');
              };
            }
            const val = Reflect.get(target, prop, target);
            return typeof val === 'function' ? val.bind(target) : val;
          },
        });
      },
    };

    const fakeFetch = vi.fn().mockResolvedValue({ status: 200 });
    const fakeQueue = { enqueue: vi.fn() };
    const fakeLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    await expect(
      processEvent({
        job: {
          id: `${eventId}_v0`,
          data: { eventObjectId: insertRes.insertedId.toString(), eventId },
          opts: { attempts: 3 },
          attemptsMade: 0,
        },
        db: dbWithFailingAudit,
        deps: {
          fetch: fakeFetch,
          queue: fakeQueue,
          logger: fakeLogger,
          config: { EVENT_TTL_DAYS: 14, DOWNSTREAM_TIMEOUT_MS: 5000 },
        },
      })
    ).rejects.toThrow('Audit write failed after delivery');

    const updated = await db.collection('events').findOne({ _id: insertRes.insertedId });
    expect(updated.status).toBe('delivered');
    expect(updated.downstreamStatus).toBe(200);
  });

  it('logs release failure and still rethrows original error if releasing claim fails', async () => {
    const eventId = 'evt_release_update_fails';
    const insertRes = await db.collection('events').insertOne({
      sourceId,
      sourceSlug: 'sim-payments',
      eventId,
      eventType: 'payment.created',
      status: 'received',
      rawBodyHash: 'hash_rel_fail',
      payload: { event: 'payment.created', amount: 100, orderId: 'ord-relfail' },
      headers: {},
      deliveryAttempts: 0,
      receivedAt: new Date(),
      updatedAt: new Date(),
    });

    const brokenDb = {
      collection(name) {
        const col = db.collection(name);
        if (name === 'schemas') {
          return new Proxy(col, {
            get(target, prop) {
              if (prop === 'findOne') {
                return async () => {
                  throw new Error('Original processing error');
                };
              }
              const val = Reflect.get(target, prop, target);
              return typeof val === 'function' ? val.bind(target) : val;
            },
          });
        }
        if (name === 'events') {
          return new Proxy(col, {
            get(target, prop) {
              if (prop === 'updateOne') {
                return async () => {
                  throw new Error('Release updateOne failed');
                };
              }
              const val = Reflect.get(target, prop, target);
              return typeof val === 'function' ? val.bind(target) : val;
            },
          });
        }
        return col;
      },
    };

    const fakeFetch = vi.fn();
    const fakeQueue = { enqueue: vi.fn() };
    const fakeLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    await expect(
      processEvent({
        job: {
          id: `${eventId}_v0`,
          data: { eventObjectId: insertRes.insertedId.toString(), eventId },
          opts: { attempts: 3 },
          attemptsMade: 0,
        },
        db: brokenDb,
        deps: {
          fetch: fakeFetch,
          queue: fakeQueue,
          logger: fakeLogger,
          config: { EVENT_TTL_DAYS: 14, DOWNSTREAM_TIMEOUT_MS: 5000 },
        },
      })
    ).rejects.toThrow('Original processing error');

    expect(fakeLogger.error).toHaveBeenCalled();
  });
});
