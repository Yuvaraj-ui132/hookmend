/**
 * phase4-hardening.test.js — Phase 4 STEP 1 tests for D54
 * (D49 worker knob test is in packages/worker/test/)
 *
 * Tests:
 * (a) D54(a): Body > MAX_BODY_SIZE -> 413 and nothing stored
 * (b) D54(d): Secure-headers middleware on /api responses
 * (c) D54(e): Production-token startup guard
 * (d) D54(c): Admin auth 401 checks
 * (e) D50: Receiver slow mode
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { MongoClient } from 'mongodb';
import supertest from 'supertest';
import crypto from 'node:crypto';

// ────────────────────────────────────────────────────────────────────────────────
// Test app factory
// ────────────────────────────────────────────────────────────────────────────────

async function buildApp(configOverrides = {}) {
  const { createApp } = await import('../../src/server.js');

  const config = {
    PORT: 0,
    NODE_ENV: 'test',
    MAX_BODY_SIZE: 512,
    TIMESTAMP_TOLERANCE_SECONDS: 300,
    INGEST_RATE_LIMIT_MAX: 1000,
    INGEST_RATE_LIMIT_WINDOW_MS: 60000,
    EVENT_TTL_DAYS: 14,
    LOG_LEVEL: 'silent',
    REDIS_URL: 'redis://localhost:6379',
    QUEUE_PREFIX: 'test',
    ADMIN_API_TOKEN: 'test-token-for-hardening-tests-xxxx',
    DOWNSTREAM_TIMEOUT_MS: 10000,
    ENABLE_AI: false,
    SSE_HEARTBEAT_MS: 25000,
    MAX_SSE_CLIENTS: 20,
    DASHBOARD_ORIGINS: 'http://localhost:5173',
    ENABLE_SIMULATOR_API: false,
    SIMULATOR_SOURCES: '',
    ALLOW_PRIVATE_DOWNSTREAM: false,
    GEMINI_RPM_LIMIT: 10,
    GEMINI_RPD_LIMIT: 100,
    MAX_SCHEMA_BYTES: 102400,
    REPLAY_MAX_EVENTS: 1000,
    ...configOverrides,
  };

  const mongod = await MongoMemoryServer.create();
  const client = new MongoClient(mongod.getUri());
  await client.connect();
  const db = client.db('hardening_test');

  const queue = {
    enqueue: vi.fn().mockResolvedValue({ id: 'test-job' }),
    ping: vi.fn().mockResolvedValue(true),
    close: vi.fn(),
    getQueue: vi.fn().mockReturnValue({ getJobCounts: vi.fn().mockResolvedValue({}) }),
    redisConnection: { status: 'ready' },
  };

  const watcher = {
    start: vi.fn(),
    stop: vi.fn(),
    subscribe: vi.fn(),
    unsubscribe: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    getClientCount: vi.fn().mockReturnValue(0),
  };

  const app = createApp({ db, queue, config, watcher });

  return { app, mongod, client, db, queue, config };
}

// ────────────────────────────────────────────────────────────────────────────────
// (a) D54(a): 413 on oversized body
// ────────────────────────────────────────────────────────────────────────────────

describe('D54(a): 413 on oversized body', () => {
  let ctx;

  beforeAll(async () => {
    ctx = await buildApp({ MAX_BODY_SIZE: 512 });
    const SECRET = 'test-secret-413-xyz';
    process.env['HMAC_413_SECRET'] = SECRET;
    await ctx.db.collection('sources').insertOne({
      slug: 'test-413',
      adapter: 'generic-hmac',
      secretEnvVar: 'HMAC_413_SECRET',
      active: true,
      downstreamUrl: 'http://localhost:9999/receive',
    });
  });

  afterAll(async () => {
    await ctx.client?.close();
    await ctx.mongod?.stop();
  });

  it('returns 413 when body exceeds MAX_BODY_SIZE', async () => {
    const oversized = JSON.stringify({ data: 'x'.repeat(600) });
    const res = await supertest(ctx.app)
      .post('/ingest/test-413')
      .set('content-type', 'application/json')
      .set('x-gateway-delivery-id', crypto.randomUUID())
      .set('x-gateway-timestamp', String(Date.now()))
      .set('x-gateway-signature', 'sha256=invalid')
      .send(oversized);

    expect(res.status).toBe(413);
  });

  it('stores nothing in DB when body exceeds MAX_BODY_SIZE', async () => {
    const before = await ctx.db.collection('events').countDocuments({});
    const oversized = JSON.stringify({ data: 'y'.repeat(600) });

    await supertest(ctx.app)
      .post('/ingest/test-413')
      .set('content-type', 'application/json')
      .set('x-gateway-delivery-id', crypto.randomUUID())
      .set('x-gateway-timestamp', String(Date.now()))
      .set('x-gateway-signature', 'sha256=invalid')
      .send(oversized);

    const after = await ctx.db.collection('events').countDocuments({});
    expect(after).toBe(before);
  });
});

// ────────────────────────────────────────────────────────────────────────────────
// (b) D54(d): Secure headers middleware
// ────────────────────────────────────────────────────────────────────────────────

describe('D54(d): Secure headers middleware', () => {
  let ctx;

  beforeAll(async () => {
    ctx = await buildApp();
  });

  afterAll(async () => {
    await ctx.client?.close();
    await ctx.mongod?.stop();
  });

  it('sets X-Content-Type-Options: nosniff on /api responses', async () => {
    const res = await supertest(ctx.app)
      .get('/api/admin/status')
      .set('Authorization', `Bearer ${ctx.config.ADMIN_API_TOKEN}`);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });

  it('sets X-Frame-Options: DENY on /api responses', async () => {
    const res = await supertest(ctx.app)
      .get('/api/admin/status')
      .set('Authorization', `Bearer ${ctx.config.ADMIN_API_TOKEN}`);
    expect(res.headers['x-frame-options']).toBe('DENY');
  });

  it('sets Referrer-Policy: no-referrer on /api responses', async () => {
    const res = await supertest(ctx.app)
      .get('/api/admin/status')
      .set('Authorization', `Bearer ${ctx.config.ADMIN_API_TOKEN}`);
    expect(res.headers['referrer-policy']).toBe('no-referrer');
  });

  it('sets Cache-Control: no-store on /api responses', async () => {
    const res = await supertest(ctx.app)
      .get('/api/admin/status')
      .set('Authorization', `Bearer ${ctx.config.ADMIN_API_TOKEN}`);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  it('sets security headers and omits X-Powered-By globally on /health', async () => {
    const res = await supertest(ctx.app).get('/health');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });
});

// ────────────────────────────────────────────────────────────────────────────────
// (c) D54(e): Production-token startup guard
// (note: config is ESM without cache busting; each test mutates env before calling getConfig())
// ────────────────────────────────────────────────────────────────────────────────

describe('D54(e): Production ADMIN_API_TOKEN startup guard', () => {
  // Save originals
  const savedEnv = {};

  beforeAll(() => {
    savedEnv.NODE_ENV = process.env.NODE_ENV;
    savedEnv.ADMIN_API_TOKEN = process.env.ADMIN_API_TOKEN;
    savedEnv.MONGODB_URI = process.env.MONGODB_URI;
  });

  afterAll(() => {
    if (savedEnv.NODE_ENV !== undefined) process.env.NODE_ENV = savedEnv.NODE_ENV;
    else delete process.env.NODE_ENV;
    if (savedEnv.ADMIN_API_TOKEN !== undefined) process.env.ADMIN_API_TOKEN = savedEnv.ADMIN_API_TOKEN;
    else delete process.env.ADMIN_API_TOKEN;
    if (savedEnv.MONGODB_URI !== undefined) process.env.MONGODB_URI = savedEnv.MONGODB_URI;
    else delete process.env.MONGODB_URI;
  });

  it('throws when NODE_ENV=production and ADMIN_API_TOKEN is missing', async () => {
    process.env.MONGODB_URI = 'mongodb://localhost:27017/test';
    process.env.NODE_ENV = 'production';
    delete process.env.ADMIN_API_TOKEN;

    const { default: getConfig } = await import('../../src/config.js');
    expect(() => getConfig()).toThrow(/ADMIN_API_TOKEN/);
  });

  it('throws when NODE_ENV=production and ADMIN_API_TOKEN equals "change-me"', async () => {
    process.env.MONGODB_URI = 'mongodb://localhost:27017/test';
    process.env.NODE_ENV = 'production';
    process.env.ADMIN_API_TOKEN = 'change-me';

    const { default: getConfig } = await import('../../src/config.js');
    expect(() => getConfig()).toThrow(/ADMIN_API_TOKEN/);
  });

  it('throws when NODE_ENV=production and ADMIN_API_TOKEN is shorter than 24 characters', async () => {
    process.env.MONGODB_URI = 'mongodb://localhost:27017/test';
    process.env.NODE_ENV = 'production';
    process.env.ADMIN_API_TOKEN = 'short';

    const { default: getConfig } = await import('../../src/config.js');
    expect(() => getConfig()).toThrow(/ADMIN_API_TOKEN/);
  });

  it('succeeds when NODE_ENV=production and ADMIN_API_TOKEN is a long secure value', async () => {
    process.env.MONGODB_URI = 'mongodb://localhost:27017/test';
    process.env.NODE_ENV = 'production';
    process.env.ADMIN_API_TOKEN = 'secure-token-that-is-at-least-24-chars';

    const { default: getConfig } = await import('../../src/config.js');
    expect(() => getConfig()).not.toThrow();
  });
});

describe('Fail-closed NODE_ENV & ADMIN_API_TOKEN startup defaults', () => {
  const envBackup = {};

  beforeEach(() => {
    envBackup.NODE_ENV = process.env.NODE_ENV;
    envBackup.ADMIN_API_TOKEN = process.env.ADMIN_API_TOKEN;
    envBackup.MONGODB_URI = process.env.MONGODB_URI;
  });

  afterEach(() => {
    if (envBackup.NODE_ENV !== undefined) process.env.NODE_ENV = envBackup.NODE_ENV;
    else delete process.env.NODE_ENV;
    if (envBackup.ADMIN_API_TOKEN !== undefined) process.env.ADMIN_API_TOKEN = envBackup.ADMIN_API_TOKEN;
    else delete process.env.ADMIN_API_TOKEN;
    if (envBackup.MONGODB_URI !== undefined) process.env.MONGODB_URI = envBackup.MONGODB_URI;
    else delete process.env.MONGODB_URI;
  });

  it('treats unset NODE_ENV as production and rejects weak/short ADMIN_API_TOKEN', async () => {
    process.env.MONGODB_URI = 'mongodb://localhost:27017/test';
    delete process.env.NODE_ENV;
    process.env.ADMIN_API_TOKEN = 'short-dev-token';

    const { default: getConfig } = await import('../../src/config.js');
    expect(() => getConfig()).toThrow(/ADMIN_API_TOKEN/);

    process.env.ADMIN_API_TOKEN = 'secure-token-that-is-at-least-24-chars';
    expect(getConfig().NODE_ENV).toBe('production');
  });

  it('treats misspelled NODE_ENV as production', async () => {
    process.env.MONGODB_URI = 'mongodb://localhost:27017/test';
    process.env.NODE_ENV = 'Development';
    process.env.ADMIN_API_TOKEN = 'short-dev-token';

    const { default: getConfig } = await import('../../src/config.js');
    expect(() => getConfig()).toThrow(/ADMIN_API_TOKEN/);

    process.env.NODE_ENV = 'staging';
    process.env.ADMIN_API_TOKEN = 'secure-token-that-is-at-least-24-chars';
    expect(getConfig().NODE_ENV).toBe('production');
  });

  it('throws on startup when ADMIN_API_TOKEN is missing even in development or test', async () => {
    process.env.MONGODB_URI = 'mongodb://localhost:27017/test';
    delete process.env.ADMIN_API_TOKEN;

    const { default: getConfig } = await import('../../src/config.js');
    process.env.NODE_ENV = 'development';
    expect(() => getConfig()).toThrow(/ADMIN_API_TOKEN/);

    process.env.NODE_ENV = 'test';
    expect(() => getConfig()).toThrow(/ADMIN_API_TOKEN/);
  });

  it('throws on startup when ADMIN_API_TOKEN is empty string in development', async () => {
    process.env.MONGODB_URI = 'mongodb://localhost:27017/test';
    process.env.NODE_ENV = 'development';
    process.env.ADMIN_API_TOKEN = '';

    const { default: getConfig } = await import('../../src/config.js');
    expect(() => getConfig()).toThrow(/ADMIN_API_TOKEN/);
  });
});

// ────────────────────────────────────────────────────────────────────────────────
// (d) D54(c): Admin auth 401 checks
// ────────────────────────────────────────────────────────────────────────────────

describe('D54(c): Admin auth 401 checks', () => {
  let ctx;

  beforeAll(async () => {
    ctx = await buildApp();
  });

  afterAll(async () => {
    await ctx.client?.close();
    await ctx.mongod?.stop();
  });

  it('returns 401 when Authorization header is missing', async () => {
    const res = await supertest(ctx.app).get('/api/admin/status');
    expect(res.status).toBe(401);
  });

  it('returns 401 when Authorization header is malformed (no Bearer)', async () => {
    const res = await supertest(ctx.app)
      .get('/api/admin/status')
      .set('Authorization', 'Token sometoken');
    expect(res.status).toBe(401);
  });

  it('returns 401 when wrong token is provided', async () => {
    const res = await supertest(ctx.app)
      .get('/api/admin/status')
      .set('Authorization', 'Bearer wrong-token-here');
    expect(res.status).toBe(401);
  });

  it('returns non-401 with correct token (auth passes)', async () => {
    const res = await supertest(ctx.app)
      .get('/api/admin/status')
      .set('Authorization', `Bearer ${ctx.config.ADMIN_API_TOKEN}`);
    // Auth passes — may be 200 or 500 depending on Redis being available in test
    expect(res.status).not.toBe(401);
  });
});

// ────────────────────────────────────────────────────────────────────────────────
// (e) D50: Receiver slow mode
// ────────────────────────────────────────────────────────────────────────────────

describe('D50: Receiver slow mode', () => {
  it('slow mode: setMode programmatically responds after delayMs', async () => {
    const { startReceiver } = await import('../../../simulator/src/receiver.js');
    const receiver = await startReceiver({ port: 0 });

    try {
      receiver.setMode('slow', 80);

      const start = Date.now();
      const res = await fetch(`http://localhost:${receiver.port}/receive`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-hookmend-event-id': 'slow-test-prog' },
        body: JSON.stringify({ test: 1 }),
      });
      const elapsed = Date.now() - start;

      expect(res.status).toBe(200);
      expect(elapsed).toBeGreaterThanOrEqual(60);
    } finally {
      await receiver.close();
    }
  });

  it('slow mode: POST /__mode {mode:"slow", delayMs} and deliver after delay', async () => {
    const { startReceiver } = await import('../../../simulator/src/receiver.js');
    const receiver = await startReceiver({ port: 0 });

    try {
      const modeRes = await fetch(`http://localhost:${receiver.port}/__mode`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'slow', delayMs: 80 }),
      });
      expect(modeRes.status).toBe(200);
      const body = await modeRes.json();
      expect(body.mode).toBe('slow');

      const start = Date.now();
      const res = await fetch(`http://localhost:${receiver.port}/receive`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-hookmend-event-id': 'slow-test-http' },
        body: JSON.stringify({ test: 1 }),
      });
      const elapsed = Date.now() - start;

      expect(res.status).toBe(200);
      expect(elapsed).toBeGreaterThanOrEqual(60);
    } finally {
      await receiver.close();
    }
  });

  it('/__stats tracks counts by x-hookmend-event-id', async () => {
    const { startReceiver } = await import('../../../simulator/src/receiver.js');
    const receiver = await startReceiver({ port: 0 });

    try {
      const evId = 'stats-test-' + Date.now();
      await fetch(`http://localhost:${receiver.port}/receive`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-hookmend-event-id': evId },
        body: JSON.stringify({}),
      });
      await fetch(`http://localhost:${receiver.port}/receive`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-hookmend-event-id': evId },
        body: JSON.stringify({}),
      });

      const statsRes = await fetch(`http://localhost:${receiver.port}/__stats`);
      const stats = await statsRes.json();
      expect(stats.stats[evId]).toBe(2);
      expect(stats.totalRequests).toBeGreaterThanOrEqual(2);
    } finally {
      await receiver.close();
    }
  });

  it('verifies x-hookmend-signature over ${timestamp}.${eventId}.${body} when signingSecret is configured', async () => {
    const { startReceiver } = await import('../../../simulator/src/receiver.js');
    const crypto = await import('node:crypto');
    const secret = 'receiver-test-signing-secret';
    const receiver = await startReceiver({ port: 0, signingSecret: secret });

    try {
      const body = JSON.stringify({ orderId: 'ord-sig-1', amount: 100 });
      const ts = String(Date.now());
      const evId = 'evt-sig-verify-1';
      const validDigest = crypto
        .createHmac('sha256', secret)
        .update(`${ts}.${evId}.${body}`)
        .digest('hex');

      // Legacy format without eventId must fail with 401
      const legacyDigest = crypto
        .createHmac('sha256', secret)
        .update(`${ts}.${body}`)
        .digest('hex');
      const legacyRes = await fetch(`http://127.0.0.1:${receiver.port}/receive`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-hookmend-event-id': evId,
          'x-hookmend-timestamp': ts,
          'x-hookmend-signature': `sha256=${legacyDigest}`,
        },
        body,
      });
      expect(legacyRes.status).toBe(401);

      // Mismatched x-hookmend-event-id must fail with 401
      const mismatchRes = await fetch(`http://127.0.0.1:${receiver.port}/receive`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-hookmend-event-id': 'evt-other-id',
          'x-hookmend-timestamp': ts,
          'x-hookmend-signature': `sha256=${validDigest}`,
        },
        body,
      });
      expect(mismatchRes.status).toBe(401);

      // Valid signature matching x-hookmend-event-id passes
      const okRes = await fetch(`http://127.0.0.1:${receiver.port}/receive`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-hookmend-event-id': evId,
          'x-hookmend-timestamp': ts,
          'x-hookmend-signature': `sha256=${validDigest}`,
        },
        body,
      });
      expect(okRes.status).toBe(200);
    } finally {
      await receiver.close();
    }
  });
});

describe('API Config Defaults', () => {
  it('defaults GEMINI_MODEL to gemini-3.8-flash when unset', async () => {
    const prevUri = process.env.MONGODB_URI;
    const prevModel = process.env.GEMINI_MODEL;
    const prevToken = process.env.ADMIN_API_TOKEN;
    process.env.MONGODB_URI = 'mongodb://localhost:27017/hookmend_test';
    process.env.ADMIN_API_TOKEN = 'test-config-defaults-token-24chars';
    delete process.env.GEMINI_MODEL;
    try {
      const { getConfig } = await import('../../src/config.js');
      expect(getConfig().GEMINI_MODEL).toBe('gemini-3.8-flash');
    } finally {
      if (prevUri === undefined) delete process.env.MONGODB_URI;
      else process.env.MONGODB_URI = prevUri;
      if (prevModel !== undefined) process.env.GEMINI_MODEL = prevModel;
      if (prevToken === undefined) delete process.env.ADMIN_API_TOKEN;
      else process.env.ADMIN_API_TOKEN = prevToken;
    }
  });

  it('reads VERSION from root package.json and serves it from /health', async () => {
    const { readFileSync } = await import('node:fs');
    const rootPkg = JSON.parse(readFileSync(new URL('../../../../package.json', import.meta.url), 'utf8'));
    const prevUri = process.env.MONGODB_URI;
    const prevToken = process.env.ADMIN_API_TOKEN;
    process.env.MONGODB_URI = 'mongodb://localhost:27017/hookmend_test';
    process.env.ADMIN_API_TOKEN = 'test-config-defaults-token-24chars';
    try {
      const { getConfig } = await import('../../src/config.js');
      const cfg = getConfig();
      expect(cfg.VERSION).toBe(rootPkg.version);

      const { createHealthRouter } = await import('../../src/routes/health.js');
      const express = (await import('express')).default;
      const app = express();
      app.use(createHealthRouter({
        db: { command: async () => ({ ok: 1 }) },
        queue: { ping: async () => true },
        config: cfg,
      }));
      const res = await supertest(app).get('/health');
      expect(res.status).toBe(200);
      expect(res.body.version).toBe(rootPkg.version);
    } finally {
      if (prevUri === undefined) delete process.env.MONGODB_URI;
      else process.env.MONGODB_URI = prevUri;
      if (prevToken === undefined) delete process.env.ADMIN_API_TOKEN;
      else process.env.ADMIN_API_TOKEN = prevToken;
    }
  });

  it('wires PROCESS_EVENT_ATTEMPTS from env/config into API queue job options (and defaults to 5)', async () => {
    vi.resetModules();
    const addCalls = [];
    vi.doMock('bullmq', () => ({
      Queue: class MockQueue {
        constructor(name) {
          this.name = name;
        }
        async add(jobName, data, opts) {
          addCalls.push({ queueName: this.name, jobName, data, opts });
          return { id: 'mock-job-1' };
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
    vi.doMock('@hookmend/common', async () => {
      const actual = await vi.importActual('@hookmend/common');
      return {
        ...actual,
        createSseWatcher: () => ({
          start: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn().mockResolvedValue(undefined),
          addListener: vi.fn(),
          removeListener: vi.fn(),
          getStatus: () => 'unavailable',
        }),
      };
    });

    const prevUri = process.env.MONGODB_URI;
    const prevToken = process.env.ADMIN_API_TOKEN;
    const prevAttempts = process.env.PROCESS_EVENT_ATTEMPTS;
    process.env.MONGODB_URI = 'mongodb://localhost:27017/hookmend_attempts_test';
    process.env.ADMIN_API_TOKEN = 'test-attempts-admin-token-24chars';
    process.env.PROCESS_EVENT_ATTEMPTS = '2';

    const fakeDb = { collection: () => ({ findOne: async () => null }), command: vi.fn().mockResolvedValue({ ok: 1 }) };

    try {
      const { startApiApp } = await import('../../src/main.js');
      const instance = await startApiApp({
        db: fakeDb,
        config: { PORT: 0, NODE_ENV: 'test', LOG_LEVEL: 'silent' },
      });
      try {
        expect(instance.config.PROCESS_EVENT_ATTEMPTS).toBe(2);
        await instance.queue.enqueue('process-event', 'process-event', { eventId: 'evt_api_att_1' });
        const added = addCalls.find((c) => c.queueName === 'process-event');
        expect(added).toBeDefined();
        expect(added.opts.attempts).toBe(2);
      } finally {
        await instance.stop();
      }

      delete process.env.PROCESS_EVENT_ATTEMPTS;
      addCalls.length = 0;
      const defaultInstance = await startApiApp({
        db: fakeDb,
        config: { PORT: 0, NODE_ENV: 'test', LOG_LEVEL: 'silent' },
      });
      try {
        expect(defaultInstance.config.PROCESS_EVENT_ATTEMPTS).toBe(5);
        await defaultInstance.queue.enqueue('process-event', 'process-event', { eventId: 'evt_api_att_2' });
        const addedDefault = addCalls.find((c) => c.queueName === 'process-event');
        expect(addedDefault).toBeDefined();
        expect(addedDefault.opts.attempts).toBe(5);
      } finally {
        await defaultInstance.stop();
      }
    } finally {
      vi.doUnmock('bullmq');
      vi.doUnmock('ioredis');
      vi.doUnmock('@hookmend/common');
      vi.restoreAllMocks();
      vi.resetModules();
      if (prevUri === undefined) delete process.env.MONGODB_URI;
      else process.env.MONGODB_URI = prevUri;
      if (prevToken === undefined) delete process.env.ADMIN_API_TOKEN;
      else process.env.ADMIN_API_TOKEN = prevToken;
      if (prevAttempts === undefined) delete process.env.PROCESS_EVENT_ATTEMPTS;
      else process.env.PROCESS_EVENT_ATTEMPTS = prevAttempts;
    }
  });

  it('defaults TRUST_PROXY_HOPS to 0 and INGEST_IP_RATE_LIMIT_MAX to 5x INGEST_RATE_LIMIT_MAX', async () => {
    const prevUri = process.env.MONGODB_URI;
    const prevToken = process.env.ADMIN_API_TOKEN;
    const prevIngestMax = process.env.INGEST_RATE_LIMIT_MAX;
    const prevIpMax = process.env.INGEST_IP_RATE_LIMIT_MAX;
    const prevHops = process.env.TRUST_PROXY_HOPS;
    process.env.MONGODB_URI = 'mongodb://localhost:27017/hookmend_test';
    process.env.ADMIN_API_TOKEN = 'test-config-defaults-token-24chars';
    delete process.env.INGEST_RATE_LIMIT_MAX;
    delete process.env.INGEST_IP_RATE_LIMIT_MAX;
    delete process.env.TRUST_PROXY_HOPS;

    try {
      const { getConfig } = await import('../../src/config.js');
      const dft = getConfig();
      expect(dft.TRUST_PROXY_HOPS).toBe(0);
      expect(dft.INGEST_RATE_LIMIT_MAX).toBe(100);
      expect(dft.INGEST_IP_RATE_LIMIT_MAX).toBe(500);

      process.env.INGEST_RATE_LIMIT_MAX = '10';
      expect(getConfig().INGEST_IP_RATE_LIMIT_MAX).toBe(50);

      process.env.INGEST_IP_RATE_LIMIT_MAX = '25';
      process.env.TRUST_PROXY_HOPS = '2';
      const custom = getConfig();
      expect(custom.INGEST_IP_RATE_LIMIT_MAX).toBe(25);
      expect(custom.TRUST_PROXY_HOPS).toBe(2);
    } finally {
      if (prevUri === undefined) delete process.env.MONGODB_URI;
      else process.env.MONGODB_URI = prevUri;
      if (prevToken === undefined) delete process.env.ADMIN_API_TOKEN;
      else process.env.ADMIN_API_TOKEN = prevToken;
      if (prevIngestMax === undefined) delete process.env.INGEST_RATE_LIMIT_MAX;
      else process.env.INGEST_RATE_LIMIT_MAX = prevIngestMax;
      if (prevIpMax === undefined) delete process.env.INGEST_IP_RATE_LIMIT_MAX;
      else process.env.INGEST_IP_RATE_LIMIT_MAX = prevIpMax;
      if (prevHops === undefined) delete process.env.TRUST_PROXY_HOPS;
      else process.env.TRUST_PROXY_HOPS = prevHops;
    }
  });

  it('normalizeIpKey groups native IPv6 by /64 and unwraps IPv4-mapped IPv6', async () => {
    const { normalizeIpKey } = await import('../../src/middleware/rateLimit.js');
    expect(normalizeIpKey('203.0.113.5')).toBe('203.0.113.5');
    expect(normalizeIpKey('::ffff:203.0.113.5')).toBe('203.0.113.5');
    expect(normalizeIpKey('::ffff:203.0.113.6')).toBe('203.0.113.6');
    expect(normalizeIpKey('2001:db8:abcd:0012::1')).toBe('2001:db8:abcd:12::/64');
    expect(normalizeIpKey('2001:0db8:abcd:12:ffff:ffff:ffff:9999')).toBe('2001:db8:abcd:12::/64');
    expect(normalizeIpKey('2001:db8:abcd:13::1')).toBe('2001:db8:abcd:13::/64');
  });

  it('caches GET /health for 2000ms before querying MongoDB and Redis again', async () => {
    const dbPing = vi.fn().mockResolvedValue({ ok: 1 });
    const queuePing = vi.fn().mockResolvedValue(true);
    const { createHealthRouter } = await import('../../src/routes/health.js');
    const express = (await import('express')).default;
    const app = express();
    app.use(createHealthRouter({
      db: { command: dbPing },
      queue: { ping: queuePing },
      config: { VERSION: '0.4.0' },
    }));

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-12T10:00:00.000Z'));
      const r1 = await supertest(app).get('/health');
      expect(r1.status).toBe(200);
      expect(dbPing).toHaveBeenCalledTimes(1);
      expect(queuePing).toHaveBeenCalledTimes(1);

      vi.setSystemTime(new Date('2026-12-12T10:00:01.000Z'));
      const r2 = await supertest(app).get('/health');
      expect(r2.status).toBe(200);
      expect(r2.body.timestamp).toBe(r1.body.timestamp);
      expect(dbPing).toHaveBeenCalledTimes(1);
      expect(queuePing).toHaveBeenCalledTimes(1);

      vi.setSystemTime(new Date('2026-12-12T10:00:02.500Z'));
      const r3 = await supertest(app).get('/health');
      expect(r3.status).toBe(200);
      expect(r3.body.timestamp).not.toBe(r1.body.timestamp);
      expect(dbPing).toHaveBeenCalledTimes(2);
      expect(queuePing).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Admin /api Rate Limiting', () => {
  let ctx;

  beforeAll(async () => {
    ctx = await buildApp({
      ADMIN_RATE_LIMIT_MAX: 3,
      ADMIN_RATE_LIMIT_WINDOW_MS: 60000,
    });
  });

  afterAll(async () => {
    await ctx.client?.close();
    await ctx.mongod?.stop();
  });

  it('enforces ADMIN_RATE_LIMIT_MAX on /api routes with flat 429 RATE_LIMITED error', async () => {
    const authHeader = `Bearer ${ctx.config.ADMIN_API_TOKEN}`;
    for (let i = 0; i < 3; i++) {
      const okRes = await supertest(ctx.app)
        .get('/api/sources')
        .set('Authorization', authHeader);
      expect(okRes.status).toBe(200);
    }

    const limitedRes = await supertest(ctx.app)
      .get('/api/sources')
      .set('Authorization', authHeader);
    expect(limitedRes.status).toBe(429);
    expect(limitedRes.body.error).toBe('RATE_LIMITED');
    expect(limitedRes.headers['x-content-type-options']).toBe('nosniff');
  });

  it('ignores faked X-Forwarded-For on /api when TRUST_PROXY_HOPS is 0 and honors it when 1', async () => {
    const { createApp } = await import('../../src/server.js');
    const auth = `Bearer ${ctx.config.ADMIN_API_TOKEN}`;

    const app0 = createApp({
      db: ctx.db,
      queue: ctx.queue,
      config: { ...ctx.config, ADMIN_RATE_LIMIT_MAX: 2, ADMIN_RATE_LIMIT_WINDOW_MS: 60000, TRUST_PROXY_HOPS: 0 },
    });
    expect((await supertest(app0).get('/api/sources').set('Authorization', auth).set('X-Forwarded-For', '203.0.113.1')).status).toBe(200);
    expect((await supertest(app0).get('/api/sources').set('Authorization', auth).set('X-Forwarded-For', '203.0.113.2')).status).toBe(200);
    expect((await supertest(app0).get('/api/sources').set('Authorization', auth).set('X-Forwarded-For', '203.0.113.3')).status).toBe(429);

    const app1 = createApp({
      db: ctx.db,
      queue: ctx.queue,
      config: { ...ctx.config, ADMIN_RATE_LIMIT_MAX: 2, ADMIN_RATE_LIMIT_WINDOW_MS: 60000, TRUST_PROXY_HOPS: 1 },
    });
    expect((await supertest(app1).get('/api/sources').set('Authorization', auth).set('X-Forwarded-For', '203.0.113.1')).status).toBe(200);
    expect((await supertest(app1).get('/api/sources').set('Authorization', auth).set('X-Forwarded-For', '203.0.113.1')).status).toBe(200);
    expect((await supertest(app1).get('/api/sources').set('Authorization', auth).set('X-Forwarded-For', '203.0.113.1')).status).toBe(429);
    expect((await supertest(app1).get('/api/sources').set('Authorization', auth).set('X-Forwarded-For', '203.0.113.2')).status).toBe(200);
  });

  it('groups IPv6 addresses by /64 on /api rate limiter', async () => {
    const { createApp } = await import('../../src/server.js');
    const auth = `Bearer ${ctx.config.ADMIN_API_TOKEN}`;

    const appV6 = createApp({
      db: ctx.db,
      queue: ctx.queue,
      config: { ...ctx.config, ADMIN_RATE_LIMIT_MAX: 2, ADMIN_RATE_LIMIT_WINDOW_MS: 60000, TRUST_PROXY_HOPS: 1 },
    });
    expect((await supertest(appV6).get('/api/sources').set('Authorization', auth).set('X-Forwarded-For', '2001:db8:1:2::1')).status).toBe(200);
    expect((await supertest(appV6).get('/api/sources').set('Authorization', auth).set('X-Forwarded-For', '2001:0db8:0001:0002:abcd::2')).status).toBe(200);
    expect((await supertest(appV6).get('/api/sources').set('Authorization', auth).set('X-Forwarded-For', '2001:db8:1:2::99')).status).toBe(429);
    expect((await supertest(appV6).get('/api/sources').set('Authorization', auth).set('X-Forwarded-For', '2001:db8:1:3::1')).status).toBe(200);
  });
});

describe('HTTP Server Slowloris Timeouts', () => {
  it('sets headersTimeout=15000 and requestTimeout=30000 in startApiApp', async () => {
    vi.resetModules();
    vi.doMock('@hookmend/common', async () => {
      const actual = await vi.importActual('@hookmend/common');
      return {
        ...actual,
        createSseWatcher: () => ({
          start: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn().mockResolvedValue(undefined),
          addListener: vi.fn(),
          removeListener: vi.fn(),
          getStatus: () => 'unavailable',
        }),
      };
    });

    const prevUri = process.env.MONGODB_URI;
    const prevToken = process.env.ADMIN_API_TOKEN;
    process.env.MONGODB_URI = 'mongodb://localhost:27017/hookmend_timeout_test';
    process.env.ADMIN_API_TOKEN = 'test-timeout-admin-token-24chars';
    const fakeDb = { collection: () => ({ findOne: async () => null }), command: vi.fn().mockResolvedValue({ ok: 1 }) };
    const fakeQueue = {
      enqueue: vi.fn(),
      ping: vi.fn().mockResolvedValue(true),
      close: vi.fn().mockResolvedValue(undefined),
      getQueue: vi.fn().mockReturnValue({ getJobCounts: vi.fn().mockResolvedValue({}) }),
    };

    try {
      const { startApiApp } = await import('../../src/main.js');
      const instance = await startApiApp({
        db: fakeDb,
        queue: fakeQueue,
        config: { PORT: 0, NODE_ENV: 'test', LOG_LEVEL: 'silent' },
      });
      try {
        expect(instance.server.headersTimeout).toBe(15000);
        expect(instance.server.requestTimeout).toBe(30000);
      } finally {
        await instance.stop();
      }
    } finally {
      vi.doUnmock('@hookmend/common');
      vi.restoreAllMocks();
      vi.resetModules();
      if (prevUri === undefined) delete process.env.MONGODB_URI;
      else process.env.MONGODB_URI = prevUri;
      if (prevToken === undefined) delete process.env.ADMIN_API_TOKEN;
      else process.env.ADMIN_API_TOKEN = prevToken;
    }
  });

  it('fails closed in startApiApp when DB has outgoingSecretEnc and OUTGOING_SECRETS_KEY is missing or invalid', async () => {
    const prevUri = process.env.MONGODB_URI;
    const prevToken = process.env.ADMIN_API_TOKEN;
    const prevKey = process.env.OUTGOING_SECRETS_KEY;
    process.env.MONGODB_URI = 'mongodb://localhost:27017/hookmend_key_fail';
    process.env.ADMIN_API_TOKEN = 'test-key-fail-admin-token-24chars';
    delete process.env.OUTGOING_SECRETS_KEY;

    const dbWithSecret = {
      collection: () => ({ findOne: async () => ({ _id: 'src_enc_1' }) }),
      command: vi.fn().mockResolvedValue({ ok: 1 }),
    };
    const fakeQueue = {
      enqueue: vi.fn(),
      ping: vi.fn().mockResolvedValue(true),
      close: vi.fn().mockResolvedValue(undefined),
      getQueue: vi.fn().mockReturnValue({ getJobCounts: vi.fn().mockResolvedValue({}) }),
    };

    try {
      const { startApiApp } = await import('../../src/main.js');
      await expect(
        startApiApp({
          db: dbWithSecret,
          queue: fakeQueue,
          config: { PORT: 0, NODE_ENV: 'test', LOG_LEVEL: 'silent', OUTGOING_SECRETS_KEY: '' },
        })
      ).rejects.toThrow(/OUTGOING_SECRETS_KEY/);

      await expect(
        startApiApp({
          db: dbWithSecret,
          queue: fakeQueue,
          config: { PORT: 0, NODE_ENV: 'test', LOG_LEVEL: 'silent', OUTGOING_SECRETS_KEY: 'bad-key' },
        })
      ).rejects.toThrow(/OUTGOING_SECRETS_KEY/);
    } finally {
      if (prevUri === undefined) delete process.env.MONGODB_URI;
      else process.env.MONGODB_URI = prevUri;
      if (prevToken === undefined) delete process.env.ADMIN_API_TOKEN;
      else process.env.ADMIN_API_TOKEN = prevToken;
      if (prevKey === undefined) delete process.env.OUTGOING_SECRETS_KEY;
      else process.env.OUTGOING_SECRETS_KEY = prevKey;
    }
  });
});
