/**
 * worker-knobs.test.js — D49: Verify worker option env vars are wired to BullMQ Worker.
 *
 * Tests that WORKER_LOCK_DURATION_MS, WORKER_STALLED_INTERVAL_MS, WORKER_MAX_STALLED_COUNT
 * are read from config and passed to the BullMQ Worker constructor as lockDuration,
 * stalledInterval, and maxStalledCount respectively.
 *
 * Defaults must equal BullMQ's defaults: 30000, 30000, 1.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';

describe('D49: Worker knob env var wiring', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it('passes lockDuration, stalledInterval, maxStalledCount from config to BullMQ Worker', async () => {
    const constructorCalls = [];

    // Mock bullmq Worker
    vi.doMock('bullmq', () => ({
      Worker: class MockWorker {
        constructor(name, processor, opts) {
          constructorCalls.push({ name, opts });
          this.on = () => this;
          this.close = vi.fn();
        }
      },
    }));

    // Mock ioredis
    vi.doMock('ioredis', () => ({
      Redis: class MockRedis {
        constructor() {
          this.on = () => this;
          this.quit = vi.fn().mockResolvedValue('OK');
          this.status = 'ready';
        }
      },
    }));

    const { createProcessEventWorker } = await import('../src/process-event/index.js');

    const fakeDb = {};
    const fakeQueue = { enqueue: vi.fn() };
    const fakeLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    createProcessEventWorker({
      db: fakeDb,
      queue: fakeQueue,
      config: {
        REDIS_URL: 'redis://localhost:6379',
        QUEUE_PREFIX: 'test',
        WORKER_CONCURRENCY: '1',
        WORKER_LOCK_DURATION_MS: '4000',
        WORKER_STALLED_INTERVAL_MS: '2000',
        WORKER_MAX_STALLED_COUNT: '3',
      },
      logger: fakeLogger,
    });

    expect(constructorCalls).toHaveLength(1);
    const opts = constructorCalls[0].opts;
    expect(opts.lockDuration).toBe(4000);
    expect(opts.stalledInterval).toBe(2000);
    expect(opts.maxStalledCount).toBe(3);
  });

  it('uses BullMQ defaults when knob env vars are not set', async () => {
    const constructorCalls = [];

    vi.doMock('bullmq', () => ({
      Worker: class MockWorker {
        constructor(name, processor, opts) {
          constructorCalls.push({ name, opts });
          this.on = () => this;
          this.close = vi.fn();
        }
      },
    }));

    vi.doMock('ioredis', () => ({
      Redis: class MockRedis {
        constructor() {
          this.on = () => this;
          this.quit = vi.fn().mockResolvedValue('OK');
          this.status = 'ready';
        }
      },
    }));

    const { createProcessEventWorker } = await import('../src/process-event/index.js');

    createProcessEventWorker({
      db: {},
      queue: { enqueue: vi.fn() },
      config: {
        REDIS_URL: 'redis://localhost:6379',
        QUEUE_PREFIX: 'test',
        WORKER_CONCURRENCY: '1',
        // No WORKER_LOCK_DURATION_MS, WORKER_STALLED_INTERVAL_MS, WORKER_MAX_STALLED_COUNT
      },
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });

    expect(constructorCalls).toHaveLength(1);
    const opts = constructorCalls[0].opts;
    // BullMQ defaults
    expect(opts.lockDuration).toBe(30000);
    expect(opts.stalledInterval).toBe(30000);
    expect(opts.maxStalledCount).toBe(1);
  });
});

describe('Worker fail-closed startup & MongoClient pool cap', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it('throws when MONGODB_URI is missing', async () => {
    const { startWorkerApp } = await import('../src/main.js');
    await expect(
      startWorkerApp({ config: { MONGODB_URI: '' }, logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } })
    ).rejects.toThrow(/MONGODB_URI/);
  });

  it('throws in production when REDIS_URL is missing', async () => {
    const prevRedis = process.env.REDIS_URL;
    delete process.env.REDIS_URL;
    try {
      const { startWorkerApp } = await import('../src/main.js');
      await expect(
        startWorkerApp({
          config: { NODE_ENV: 'production', MONGODB_URI: 'mongodb://localhost:27017/test' },
          logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        })
      ).rejects.toThrow(/REDIS_URL/);
    } finally {
      if (prevRedis !== undefined) process.env.REDIS_URL = prevRedis;
    }
  });

  it('treats unset or misspelled NODE_ENV as production and requires explicit REDIS_URL', async () => {
    const prevEnv = process.env.NODE_ENV;
    const prevRedis = process.env.REDIS_URL;
    delete process.env.REDIS_URL;
    try {
      const { startWorkerApp } = await import('../src/main.js');

      delete process.env.NODE_ENV;
      await expect(
        startWorkerApp({
          config: { MONGODB_URI: 'mongodb://localhost:27017/test' },
          logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        })
      ).rejects.toThrow(/REDIS_URL/);

      process.env.NODE_ENV = 'Development';
      await expect(
        startWorkerApp({
          config: { MONGODB_URI: 'mongodb://localhost:27017/test' },
          logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        })
      ).rejects.toThrow(/REDIS_URL/);

      process.env.NODE_ENV = 'test';
      await expect(
        startWorkerApp({
          config: { NODE_ENV: 'staging', MONGODB_URI: 'mongodb://localhost:27017/test' },
          logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        })
      ).rejects.toThrow(/REDIS_URL/);
    } finally {
      if (prevEnv !== undefined) process.env.NODE_ENV = prevEnv;
      else delete process.env.NODE_ENV;
      if (prevRedis !== undefined) process.env.REDIS_URL = prevRedis;
    }
  });

  it('defaults MongoClient maxPoolSize to 5 in @hookmend/common connectDb', async () => {
    const ctorCalls = [];
    vi.doMock('mongodb', () => ({
      MongoClient: class MockMongoClient {
        constructor(uri, opts) {
          ctorCalls.push({ uri, opts });
        }
        async connect() {}
        db() {
          const mockColl = { createIndex: vi.fn().mockResolvedValue('ok') };
          return { collection: () => mockColl };
        }
        async close() {}
      },
    }));

    const prevPool = process.env.MONGO_MAX_POOL_SIZE;
    delete process.env.MONGO_MAX_POOL_SIZE;
    try {
      const { connectDb, closeDb } = await import('../../common/src/db/client.js');
      await connectDb('mongodb://localhost:27017/pool_cap_test');
      expect(ctorCalls).toEqual([
        { uri: 'mongodb://localhost:27017/pool_cap_test', opts: { maxPoolSize: 5 } },
      ]);
      await closeDb();
    } finally {
      if (prevPool !== undefined) process.env.MONGO_MAX_POOL_SIZE = prevPool;
    }
  });

  it('wires PROCESS_EVENT_ATTEMPTS from env into worker queue job options (and defaults to 5)', async () => {
    const addCalls = [];
    vi.doMock('bullmq', () => ({
      Worker: class MockWorker {
        constructor() {
          this.on = () => this;
          this.close = vi.fn().mockResolvedValue(undefined);
        }
      },
      Queue: class MockQueue {
        constructor(name) {
          this.name = name;
        }
        async add(jobName, data, opts) {
          addCalls.push({ queueName: this.name, jobName, data, opts });
          return { id: 'mock-job-w1' };
        }
        async close() {}
      },
    }));
    vi.doMock('ioredis', () => ({
      Redis: class MockRedis {
        constructor() {
          this.on = () => this;
          this.quit = vi.fn().mockResolvedValue('OK');
          this.ping = vi.fn().mockResolvedValue('PONG');
        }
      },
    }));

    const prevAttempts = process.env.PROCESS_EVENT_ATTEMPTS;
    const prevUri = process.env.MONGODB_URI;
    const prevRedis = process.env.REDIS_URL;
    process.env.MONGODB_URI = 'mongodb://localhost:27017/hookmend_worker_attempts';
    process.env.REDIS_URL = 'redis://localhost:6379';
    process.env.PROCESS_EVENT_ATTEMPTS = '2';

    const emptyCursor = { limit: () => ({ toArray: async () => [] }) };
    const fakeDb = { collection: () => ({ find: () => emptyCursor, findOne: async () => null }) };

    try {
      const { startWorkerApp } = await import('../src/main.js');
      const workerApp = await startWorkerApp({
        db: fakeDb,
        config: { NODE_ENV: 'test', LOG_LEVEL: 'silent', RECONCILE_INTERVAL_MS: 600000 },
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      });
      try {
        await workerApp.queue.enqueue('process-event', 'process-event', { eventId: 'evt_worker_att_1' });
        expect(addCalls[0].opts.attempts).toBe(2);
      } finally {
        await workerApp.stop();
      }

      delete process.env.PROCESS_EVENT_ATTEMPTS;
      addCalls.length = 0;
      const defaultApp = await startWorkerApp({
        db: fakeDb,
        config: { NODE_ENV: 'test', LOG_LEVEL: 'silent', RECONCILE_INTERVAL_MS: 600000 },
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      });
      try {
        await defaultApp.queue.enqueue('process-event', 'process-event', { eventId: 'evt_worker_att_2' });
        expect(addCalls[0].opts.attempts).toBe(5);
      } finally {
        await defaultApp.stop();
      }
    } finally {
      if (prevAttempts === undefined) delete process.env.PROCESS_EVENT_ATTEMPTS;
      else process.env.PROCESS_EVENT_ATTEMPTS = prevAttempts;
      if (prevUri === undefined) delete process.env.MONGODB_URI;
      else process.env.MONGODB_URI = prevUri;
      if (prevRedis === undefined) delete process.env.REDIS_URL;
      else process.env.REDIS_URL = prevRedis;
    }
  });

  it('fails closed in startWorkerApp when DB has outgoingSecretEnc and OUTGOING_SECRETS_KEY is missing or invalid', async () => {
    const dbWithSecret = {
      collection: () => ({ findOne: async () => ({ _id: 'src_enc_1' }) }),
    };
    const { startWorkerApp } = await import('../src/main.js');
    await expect(
      startWorkerApp({
        db: dbWithSecret,
        queue: { enqueue: vi.fn(), close: vi.fn() },
        config: { NODE_ENV: 'test', LOG_LEVEL: 'silent', OUTGOING_SECRETS_KEY: '' },
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      })
    ).rejects.toThrow(/OUTGOING_SECRETS_KEY/);

    await expect(
      startWorkerApp({
        db: dbWithSecret,
        queue: { enqueue: vi.fn(), close: vi.fn() },
        config: { NODE_ENV: 'test', LOG_LEVEL: 'silent', OUTGOING_SECRETS_KEY: 'bad-key' },
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      })
    ).rejects.toThrow(/OUTGOING_SECRETS_KEY/);
  });
});
