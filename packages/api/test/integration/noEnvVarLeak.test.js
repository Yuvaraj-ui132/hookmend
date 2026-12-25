import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { randomBytes } from 'node:crypto';
import supertest from 'supertest';
import { createApp } from '../../src/server.js';
import { createQueue } from '../../src/queue/stub.js';
import { connectDb } from '../../src/db/client.js';
import logger from '../../src/logger.js';

const ADMIN_TOKEN = 'test-no-env-leak-admin-token-24ch';
const AUTH = { Authorization: `Bearer ${ADMIN_TOKEN}` };
const SECRETS_KEY = randomBytes(32).toString('base64');

const CUR_ENV = 'SYNTH_CUR_ENV_NAME_ZZ99';
const PREV_ENV = 'SYNTH_PREV_ENV_NAME_ZZ99';
const CUR_VAL = 'synth-cur-val-at-least-32-bytes-zz99';
const PREV_VAL = 'synth-prev-val-at-least-32-bytes-zz99';
const SLUG = 'no-leak-src';

describe('Secret env var name and value non-leakage across endpoints and logs', () => {
  let mongod, mongoClient, db, app, request, queue;
  let logChunks;
  let spies;

  function captureLog(...args) {
    logChunks.push(JSON.stringify(args));
  }

  function assertNoLeak(label, res) {
    const bodyStr = JSON.stringify(res.body ?? '');
    const headersStr = JSON.stringify(res.headers ?? {});
    for (const needle of [CUR_ENV, PREV_ENV, CUR_VAL, PREV_VAL]) {
      expect(bodyStr, `${label} response body leaked ${needle}`).not.toContain(needle);
      expect(headersStr, `${label} response headers leaked ${needle}`).not.toContain(needle);
    }
  }

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    const uri = mongod.getUri() + 'hookmend_no_env_leak';
    process.env.MONGODB_URI = uri;

    mongoClient = await connectDb(uri);
    db = mongoClient.db();
    queue = createQueue();

    app = createApp({
      db,
      queue,
      config: {
        PORT: 0,
        NODE_ENV: 'test',
        MONGODB_URI: uri,
        ADMIN_API_TOKEN: ADMIN_TOKEN,
        MAX_BODY_SIZE: 524288,
        TIMESTAMP_TOLERANCE_SECONDS: 300,
        INGEST_RATE_LIMIT_MAX: 1000,
        INGEST_RATE_LIMIT_WINDOW_MS: 60000,
        ADMIN_RATE_LIMIT_MAX: 1000,
        EVENT_TTL_DAYS: 14,
        LOG_LEVEL: 'silent',
        VERSION: '2.1.1',
        ENABLE_SIMULATOR_API: true,
        SIMULATOR_SOURCES: SLUG,
        OUTGOING_SECRETS_KEY: SECRETS_KEY,
        ROTATION_MAX_HOURS: 168,
      },
    });
    request = supertest(app);
  });

  afterAll(async () => {
    await mongoClient.close();
    await mongod.stop();
  });

  beforeEach(async () => {
    await db.collection('sources').deleteMany({});
    await db.collection('events').deleteMany({});
    await db.collection('audit_log').deleteMany({});
    process.env[CUR_ENV] = CUR_VAL;
    process.env[PREV_ENV] = PREV_VAL;
    logChunks = [];
    spies = ['error', 'warn', 'info', 'debug', 'fatal'].map((lvl) =>
      vi.spyOn(logger, lvl).mockImplementation(captureLog)
    );
  });

  afterEach(() => {
    for (const s of spies) s.mockRestore();
    delete process.env[CUR_ENV];
    delete process.env[PREV_ENV];
  });

  it('never leaks env var names or secret values in any source response, error response, or log', async () => {
    // 1. Create source with outgoing secret
    const createRes = await request
      .post('/api/sources')
      .set(AUTH)
      .send({
        slug: SLUG,
        name: 'No Leak Source',
        adapter: 'generic-hmac',
        secretEnvVar: CUR_ENV,
        downstreamUrl: 'https://api.example.com/hook',
        generateOutgoingSecret: true,
      });
    expect(createRes.status).toBe(201);
    expect(createRes.body.hasOutgoingSecret).toBe(true);
    expect(createRes.body).not.toHaveProperty('outgoingSecretEnc');
    assertNoLeak('POST /api/sources', createRes);

    const sourceId = createRes.body._id;

    // 2. Start rotation
    const rotStartRes = await request
      .post(`/api/sources/${sourceId}/rotation`)
      .set(AUTH)
      .send({ previousSecretEnvVar: PREV_ENV, validForHours: 24 });
    expect(rotStartRes.status).toBe(200);
    expect(rotStartRes.body.rotation.active).toBe(true);
    expect(rotStartRes.body.hasOutgoingSecret).toBe(true);
    assertNoLeak('POST /api/sources/:id/rotation', rotStartRes);

    // 3. List sources (rotation active + hasOutgoingSecret both accurate, no secret fields)
    const listRes = await request.get('/api/sources').set(AUTH);
    expect(listRes.status).toBe(200);
    const listed = listRes.body.find((s) => s.slug === SLUG);
    expect(listed.rotation.active).toBe(true);
    expect(new Date(listed.rotation.validUntil).getTime()).toBeGreaterThan(Date.now());
    expect(listed.hasOutgoingSecret).toBe(true);
    expect(listed).not.toHaveProperty('outgoingSecretEnc');
    assertNoLeak('GET /api/sources', listRes);

    // 4. Get source by ID
    const getRes = await request.get(`/api/sources/${sourceId}`).set(AUTH);
    expect(getRes.status).toBe(200);
    expect(getRes.body.rotation.active).toBe(true);
    expect(new Date(getRes.body.rotation.validUntil).getTime()).toBeGreaterThan(Date.now());
    expect(getRes.body.hasOutgoingSecret).toBe(true);
    expect(getRes.body).not.toHaveProperty('outgoingSecretEnc');
    assertNoLeak('GET /api/sources/:id', getRes);

    // 5. Patch source
    const patchRes = await request
      .patch(`/api/sources/${sourceId}`)
      .set(AUTH)
      .send({ name: 'No Leak Source Updated' });
    expect(patchRes.status).toBe(200);
    expect(patchRes.body.rotation.active).toBe(true);
    expect(patchRes.body.hasOutgoingSecret).toBe(true);
    expect(patchRes.body).not.toHaveProperty('outgoingSecretEnc');
    assertNoLeak('PATCH /api/sources/:id', patchRes);

    // 7. End rotation
    const rotEndRes = await request
      .post(`/api/sources/${sourceId}/rotation/end`)
      .set(AUTH);
    expect(rotEndRes.status).toBe(200);
    expect(rotEndRes.body.rotation.active).toBe(false);
    expect(rotEndRes.body.rotation.validUntil).toBeNull();
    expect(rotEndRes.body.hasOutgoingSecret).toBe(true);
    assertNoLeak('POST /api/sources/:id/rotation/end', rotEndRes);

    // Confirm both GET /api/sources and GET /api/sources/:id reflect ended rotation
    const listAfterEnd = await request.get('/api/sources').set(AUTH);
    expect(listAfterEnd.status).toBe(200);
    const listedAfterEnd = listAfterEnd.body.find((s) => s.slug === SLUG);
    expect(listedAfterEnd.rotation.active).toBe(false);
    expect(listedAfterEnd.rotation.validUntil).toBeNull();
    assertNoLeak('GET /api/sources (after end)', listAfterEnd);

    const getAfterEnd = await request.get(`/api/sources/${sourceId}`).set(AUTH);
    expect(getAfterEnd.status).toBe(200);
    expect(getAfterEnd.body.rotation.active).toBe(false);
    expect(getAfterEnd.body.rotation.validUntil).toBeNull();
    assertNoLeak('GET /api/sources/:id (after end)', getAfterEnd);

    // Logs must never contain env var names or secret values
    const allLogs = logChunks.join('\n');
    for (const needle of [CUR_ENV, PREV_ENV, CUR_VAL, PREV_VAL]) {
      expect(allLogs, `logger output leaked ${needle}`).not.toContain(needle);
    }
  });

  it('never leaks env var names or values in 500 responses or logs when secret is unset on simulate and ingest', async () => {
    const createRes = await request
      .post('/api/sources')
      .set(AUTH)
      .send({
        slug: SLUG,
        name: 'No Leak Source',
        adapter: 'generic-hmac',
        secretEnvVar: CUR_ENV,
        downstreamUrl: 'https://api.example.com/hook',
      });
    expect(createRes.status).toBe(201);

    delete process.env[CUR_ENV];

    // 1. Force 500 on POST /api/simulate
    const simRes = await request
      .post('/api/simulate')
      .set(AUTH)
      .send({ sourceSlug: SLUG, count: 1, drift: 'none' });
    expect(simRes.status).toBe(500);
    expect(simRes.body.error).toBe('INTERNAL_ERROR');
    expect(simRes.body.message).toMatch(/simulator secret not configured/i);
    assertNoLeak('POST /api/simulate (500)', simRes);

    // 2. Force 500 on POST /ingest/:slug
    const ingestRes = await request
      .post(`/ingest/${SLUG}`)
      .set('content-type', 'application/json')
      .send(JSON.stringify({ event: 'payment.created', orderId: 'ord-1' }));
    expect(ingestRes.status).toBe(500);
    expect(ingestRes.body.error).toBe('INTERNAL_ERROR');
    assertNoLeak('POST /ingest/:slug (500)', ingestRes);

    const allLogs = logChunks.join('\n');
    expect(allLogs).toContain(SLUG);
    for (const needle of [CUR_ENV, PREV_ENV, CUR_VAL, PREV_VAL]) {
      expect(allLogs, `logger output leaked ${needle}`).not.toContain(needle);
    }
  });
});
