import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { MongoClient, ObjectId } from 'mongodb';
import { UnrecoverableError } from 'bullmq';
import { encryptOutgoingSecret, generateOutgoingSecret } from '@hookmend/common';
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

  it('sets status dead immediately on attempt 1 with 0 HTTP calls and no secret logs on OUTGOING_SECRET_DECRYPT_FAILED', async () => {
    const key = randomBytes(32).toString('base64');
    const wrongKey = randomBytes(32).toString('base64');
    const plaintext = generateOutgoingSecret();
    const enc = encryptOutgoingSecret(plaintext, key);

    await db.collection('sources').updateOne(
      { _id: sourceId },
      { $set: { outgoingSecretEnc: enc } }
    );

    const eventId = 'evt_decrypt_dead';
    const insertRes = await db.collection('events').insertOne({
      sourceId,
      sourceSlug: 'sim-payments',
      eventId,
      eventType: 'payment.created',
      status: 'received',
      rawBodyHash: 'hash_decrypt',
      payload: { event: 'payment.created', amount: 100, orderId: 'ord-1' },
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
          config: {
            EVENT_TTL_DAYS: 14,
            DOWNSTREAM_TIMEOUT_MS: 5000,
            OUTGOING_SECRETS_KEY: wrongKey,
            OUTGOING_SIGNING_SECRET: 'global-fallback-must-not-be-used',
          },
        },
      })
    ).rejects.toBeInstanceOf(UnrecoverableError);

    expect(fakeFetch).not.toHaveBeenCalled();

    const updated = await db.collection('events').findOne({ _id: insertRes.insertedId });
    expect(updated.status).toBe('dead');
    expect(updated.deliveryAttempts).toBe(1);
    expect(updated.lastError.code).toBe('OUTGOING_SECRET_DECRYPT_FAILED');
    expect(updated.expireAt).toBeInstanceOf(Date);

    const leakSurface = JSON.stringify({
      lastError: updated.lastError,
      info: fakeLogger.info.mock.calls,
      warn: fakeLogger.warn.mock.calls,
      error: fakeLogger.error.mock.calls,
    });
    for (const secret of [key, wrongKey, plaintext, enc.ct, enc.iv, enc.tag]) {
      expect(leakSurface).not.toContain(secret);
    }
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

    let releaseFetch;
    const otherWorkerRejected = new Promise((resolve) => {
      releaseFetch = resolve;
    });
    const fakeFetch = vi.fn(async () => {
      await Promise.race([
        otherWorkerRejected,
        new Promise((resolve) => setTimeout(resolve, 2000)),
      ]);
      return { status: 200 };
    });
    const fakeQueue = { enqueue: vi.fn() };
    const fakeLogger1 = { info: vi.fn(), warn: vi.fn(() => releaseFetch()), error: vi.fn() };
    const fakeLogger2 = { info: vi.fn(), warn: vi.fn(() => releaseFetch()), error: vi.fn() };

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

  it('error after claim, then retry: the event is delivered exactly once', async () => {
    const eventId = 'evt_post_claim_retry';
    const insertRes = await db.collection('events').insertOne({
      sourceId,
      sourceSlug: 'sim-payments',
      eventId,
      eventType: 'payment.created',
      status: 'received',
      rawBodyHash: 'hash_post_claim_1',
      payload: { event: 'payment.created', amount: 100, orderId: 'ord-retry' },
      headers: {},
      deliveryAttempts: 0,
      receivedAt: new Date(),
      updatedAt: new Date(),
    });

    let failOnce = true;
    const flakyDb = {
      collection(name) {
        const coll = db.collection(name);
        if (name !== 'sources') return coll;
        return new Proxy(coll, {
          get(target, prop) {
            if (prop === 'findOne') {
              return async (...args) => {
                if (failOnce) {
                  failOnce = false;
                  throw new Error('Temporary database error');
                }
                return target.findOne(...args);
              };
            }
            const val = target[prop];
            return typeof val === 'function' ? val.bind(target) : val;
          },
        });
      },
    };

    const fakeFetch = vi.fn().mockResolvedValue({ status: 200 });
    const fakeQueue = { enqueue: vi.fn() };
    const fakeLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    const jobAttempt1 = {
      id: `${eventId}_v0`,
      data: { eventObjectId: insertRes.insertedId.toString(), eventId },
      opts: { attempts: 3 },
      attemptsMade: 0,
    };

    await expect(
      processEvent({
        job: jobAttempt1,
        db: flakyDb,
        deps: {
          fetch: fakeFetch,
          queue: fakeQueue,
          logger: fakeLogger,
          config: { EVENT_TTL_DAYS: 14, DOWNSTREAM_TIMEOUT_MS: 5000 },
        },
      })
    ).rejects.toThrow('Temporary database error');

    expect(fakeFetch).not.toHaveBeenCalled();
    const afterFirst = await db.collection('events').findOne({ _id: insertRes.insertedId });
    expect(afterFirst.status).toBe('failed');
    expect(afterFirst.lastError?.message).toContain('Temporary database error');

    const jobAttempt2 = { ...jobAttempt1, attemptsMade: 1 };
    await processEvent({
      job: jobAttempt2,
      db: flakyDb,
      deps: {
        fetch: fakeFetch,
        queue: fakeQueue,
        logger: fakeLogger,
        config: { EVENT_TTL_DAYS: 14, DOWNSTREAM_TIMEOUT_MS: 5000 },
      },
    });

    expect(fakeFetch).toHaveBeenCalledTimes(1);
    const finalDoc = await db.collection('events').findOne({ _id: insertRes.insertedId });
    expect(finalDoc.status).toBe('delivered');
  });

  it('error on every attempt: the event is not left in "processing"', async () => {
    const eventId = 'evt_post_claim_all_fail';
    const insertRes = await db.collection('events').insertOne({
      sourceId,
      sourceSlug: 'sim-payments',
      eventId,
      eventType: 'payment.created',
      status: 'received',
      rawBodyHash: 'hash_post_claim_2',
      payload: { event: 'payment.created', amount: 100, orderId: 'ord-all-fail' },
      headers: {},
      deliveryAttempts: 0,
      receivedAt: new Date(),
      updatedAt: new Date(),
    });

    const failingSchemasDb = {
      collection(name) {
        const coll = db.collection(name);
        if (name !== 'schemas') return coll;
        return new Proxy(coll, {
          get(target, prop) {
            if (prop === 'findOne') {
              return async () => {
                throw new Error('Persistent schema lookup failure');
              };
            }
            const val = target[prop];
            return typeof val === 'function' ? val.bind(target) : val;
          },
        });
      },
    };

    const fakeFetch = vi.fn().mockResolvedValue({ status: 200 });
    const fakeQueue = { enqueue: vi.fn() };
    const fakeLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    for (let attempt = 0; attempt < 3; attempt++) {
      await expect(
        processEvent({
          job: {
            id: `${eventId}_v0`,
            data: { eventObjectId: insertRes.insertedId.toString(), eventId },
            opts: { attempts: 3 },
            attemptsMade: attempt,
          },
          db: failingSchemasDb,
          deps: {
            fetch: fakeFetch,
            queue: fakeQueue,
            logger: fakeLogger,
            config: { EVENT_TTL_DAYS: 14, DOWNSTREAM_TIMEOUT_MS: 5000 },
          },
        })
      ).rejects.toThrow('Persistent schema lookup failure');

      const docAfterAttempt = await db.collection('events').findOne({ _id: insertRes.insertedId });
      expect(docAfterAttempt.status).not.toBe('processing');
      expect(docAfterAttempt.status).toBe('failed');
      expect(docAfterAttempt.lastError?.message).toContain('Persistent schema lookup failure');
      expect(docAfterAttempt.statusChangedAt).toBeInstanceOf(Date);
    }

    expect(fakeFetch).not.toHaveBeenCalled();
  });

  it('source not found: event is "dead" with expireAt and audit log entry', async () => {
    const missingSourceId = new ObjectId();
    const eventId = 'evt_missing_source';
    const insertRes = await db.collection('events').insertOne({
      sourceId: missingSourceId,
      sourceSlug: 'deleted-source',
      eventId,
      eventType: 'payment.created',
      status: 'received',
      rawBodyHash: 'hash_missing_src',
      payload: { event: 'payment.created', amount: 100, orderId: 'ord-missing' },
      headers: {},
      deliveryAttempts: 0,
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
    ).rejects.toThrow(UnrecoverableError);

    const updated = await db.collection('events').findOne({ _id: insertRes.insertedId });
    expect(updated.status).toBe('dead');
    expect(updated.expireAt).toBeInstanceOf(Date);
    expect(updated.lastError).toBeDefined();

    const audit = await db.collection('audit_log').findOne({
      entityId: insertRes.insertedId,
      action: 'event.dead',
    });
    expect(audit).not.toBeNull();
    expect(fakeFetch).not.toHaveBeenCalled();
  });

  it('error after status became "delivered": status stays "delivered"', async () => {
    const eventId = 'evt_err_after_delivered';
    const insertRes = await db.collection('events').insertOne({
      sourceId,
      sourceSlug: 'sim-payments',
      eventId,
      eventType: 'payment.created',
      status: 'received',
      rawBodyHash: 'hash_after_delivered',
      payload: { event: 'payment.created', amount: 100, orderId: 'ord-delivered' },
      headers: {},
      deliveryAttempts: 0,
      receivedAt: new Date(),
      updatedAt: new Date(),
    });

    // Simulate event transitioning to "delivered" concurrently before a post-claim DB error occurs
    const racingDb = {
      collection(name) {
        const coll = db.collection(name);
        if (name !== 'sources') return coll;
        return new Proxy(coll, {
          get(target, prop) {
            if (prop === 'findOne') {
              return async () => {
                await db.collection('events').updateOne(
                  { _id: insertRes.insertedId },
                  { $set: { status: 'delivered', processedAt: new Date() } }
                );
                throw new Error('Late post-claim error after delivery');
              };
            }
            const val = target[prop];
            return typeof val === 'function' ? val.bind(target) : val;
          },
        });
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
        db: racingDb,
        deps: {
          fetch: fakeFetch,
          queue: fakeQueue,
          logger: fakeLogger,
          config: { EVENT_TTL_DAYS: 14, DOWNSTREAM_TIMEOUT_MS: 5000 },
        },
      })
    ).rejects.toThrow('Late post-claim error after delivery');

    const finalDoc = await db.collection('events').findOne({ _id: insertRes.insertedId });
    expect(finalDoc.status).toBe('delivered');
  });

  it('logs release error and still rethrows original error when claim-release update itself fails', async () => {
    const eventId = 'evt_release_update_fails';
    const insertRes = await db.collection('events').insertOne({
      sourceId,
      sourceSlug: 'sim-payments',
      eventId,
      eventType: 'payment.created',
      status: 'received',
      rawBodyHash: 'hash_release_fail',
      payload: { event: 'payment.created', amount: 100, orderId: 'ord-rel-fail' },
      headers: {},
      deliveryAttempts: 0,
      receivedAt: new Date(),
      updatedAt: new Date(),
    });

    const brokenDb = {
      collection(name) {
        const coll = db.collection(name);
        if (name === 'sources') {
          return {
            findOne: async () => {
              throw new Error('Original downstream lookup error');
            },
          };
        }
        if (name === 'events') {
          return new Proxy(coll, {
            get(target, prop) {
              if (prop === 'updateOne') {
                return async () => {
                  throw new Error('Release updateOne DB failure');
                };
              }
              const val = target[prop];
              return typeof val === 'function' ? val.bind(target) : val;
            },
          });
        }
        return coll;
      },
    };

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
          fetch: vi.fn(),
          queue: { enqueue: vi.fn() },
          logger: fakeLogger,
          config: { EVENT_TTL_DAYS: 14, DOWNSTREAM_TIMEOUT_MS: 5000 },
        },
      })
    ).rejects.toThrow('Original downstream lookup error');

    expect(fakeLogger.error).toHaveBeenCalled();
  });
});
