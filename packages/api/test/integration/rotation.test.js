import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import supertest from 'supertest';
import crypto from 'node:crypto';
import { createApp } from '../../src/server.js';
import { createQueue } from '../../src/queue/stub.js';
import { connectDb } from '../../src/db/client.js';

const ADMIN_TOKEN = 'test-rotation-admin-token-24chars';
const AUTH = { Authorization: `Bearer ${ADMIN_TOKEN}` };

const CUR_ENV = 'ROT_TEST_CURRENT_SECRET';
const PREV_ENV = 'ROT_TEST_PREVIOUS_SECRET';
const SHORT_ENV = 'ROT_TEST_SHORT_SECRET';
const SAME_ENV = 'ROT_TEST_SAME_SECRET';
const MISSING_ENV = 'ROT_TEST_MISSING_SECRET';

const CUR_VAL = 'synthetic-current-secret-value-at-least-32-bytes';
const PREV_VAL = 'synthetic-previous-secret-value-at-least-32-bytes';
const SHORT_VAL = 'too-short-secret';

const SIM_SLUG = 'rot-sim-src';
const GH_SLUG = 'rot-gh-src';

function signGeneric(secret, ts, deliveryId, bodyStr) {
  return (
    'sha256=' +
    crypto
      .createHmac('sha256', secret)
      .update(`${ts}.${deliveryId}.${bodyStr}`)
      .digest('hex')
  );
}

function signGithub(secret, bodyStr) {
  return 'sha256=' + crypto.createHmac('sha256', secret).update(bodyStr).digest('hex');
}

describe('Secret rotation with overlap window (D59)', () => {
  let mongod, mongoClient, db, queue, clockMs, app, request, simSourceId, ghSourceId;

  function buildApp(overrides = {}) {
    return createApp({
      db,
      queue,
      config: {
        PORT: 0,
        NODE_ENV: 'test',
        MONGODB_URI: process.env.MONGODB_URI,
        ADMIN_API_TOKEN: ADMIN_TOKEN,
        MAX_BODY_SIZE: 524288,
        TIMESTAMP_TOLERANCE_SECONDS: 300,
        INGEST_RATE_LIMIT_MAX: 1000,
        INGEST_RATE_LIMIT_WINDOW_MS: 60000,
        ADMIN_RATE_LIMIT_MAX: 1000,
        EVENT_TTL_DAYS: 14,
        LOG_LEVEL: 'silent',
        VERSION: '2.1.0',
        ROTATION_MAX_HOURS: 168,
        now: () => clockMs,
        ...overrides,
      },
    });
  }

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    const uri = mongod.getUri() + 'hookmend_rotation';
    process.env.MONGODB_URI = uri;

    mongoClient = await connectDb(uri);
    db = mongoClient.db();
    queue = createQueue();
  });

  afterAll(async () => {
    await mongoClient.close();
    await mongod.stop();
  });

  beforeEach(async () => {
    clockMs = Date.now();
    process.env[CUR_ENV] = CUR_VAL;
    process.env[PREV_ENV] = PREV_VAL;
    process.env[SHORT_ENV] = SHORT_VAL;
    process.env[SAME_ENV] = CUR_VAL;
    delete process.env[MISSING_ENV];

    queue.jobs.length = 0;
    await db.collection('sources').deleteMany({});
    await db.collection('events').deleteMany({});
    await db.collection('audit_log').deleteMany({});

    const now = new Date(clockMs);
    const simRes = await db.collection('sources').insertOne({
      slug: SIM_SLUG,
      name: 'Rotation Sim',
      adapter: 'generic-hmac',
      secretEnvVar: CUR_ENV,
      downstreamUrl: 'http://localhost:4001/receive',
      active: true,
      createdAt: now,
      updatedAt: now,
    });
    simSourceId = simRes.insertedId;

    const ghRes = await db.collection('sources').insertOne({
      slug: GH_SLUG,
      name: 'Rotation GitHub',
      adapter: 'github',
      secretEnvVar: CUR_ENV,
      downstreamUrl: 'http://localhost:4001/receive',
      active: true,
      createdAt: now,
      updatedAt: now,
    });
    ghSourceId = ghRes.insertedId;

    app = buildApp();
    request = supertest(app);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env[CUR_ENV];
    delete process.env[PREV_ENV];
    delete process.env[SHORT_ENV];
    delete process.env[SAME_ENV];
    delete process.env[MISSING_ENV];
  });

  describe('Admin API', () => {
    it('starts rotation, validates fields, exposes state only, and writes value-free audit log', async () => {
      const startRes = await request
        .post(`/api/sources/${simSourceId}/rotation`)
        .set(AUTH)
        .send({ previousSecretEnvVar: PREV_ENV, validForHours: 24 });

      expect(startRes.status).toBe(200);
      expect(startRes.body.rotation.active).toBe(true);
      expect(new Date(startRes.body.rotation.validUntil).getTime()).toBe(clockMs + 24 * 3600_000);
      expect(startRes.body.rotation.previousSecretLastUsedAt).toBeNull();

      const serialized = JSON.stringify(startRes.body);
      expect(serialized).not.toContain(CUR_ENV);
      expect(serialized).not.toContain(PREV_ENV);
      expect(serialized).not.toContain(CUR_VAL);
      expect(serialized).not.toContain(PREV_VAL);

      const getRes = await request.get(`/api/sources/${simSourceId}`).set(AUTH);
      expect(getRes.status).toBe(200);
      expect(getRes.body.rotation).toEqual(startRes.body.rotation);
      expect(JSON.stringify(getRes.body)).not.toContain(PREV_ENV);
      expect(JSON.stringify(getRes.body)).not.toContain(CUR_ENV);

      const audit = await db.collection('audit_log').findOne({ action: 'source.rotation_started' });
      expect(audit).not.toBeNull();
      expect(audit.actor).toBe('human:admin');
      expect(audit.detail).toEqual({ validForHours: 24 });
      expect(JSON.stringify(audit)).not.toContain(CUR_ENV);
      expect(JSON.stringify(audit)).not.toContain(PREV_ENV);
      expect(JSON.stringify(audit)).not.toContain(CUR_VAL);
      expect(JSON.stringify(audit)).not.toContain(PREV_VAL);
    });

    it('enforces auth, validation, SECRET_NOT_CONFIGURED, SECRET_TOO_SHORT, SECRETS_IDENTICAL, and 409 ROTATION_ACTIVE', async () => {
      const noAuth = await request
        .post(`/api/sources/${simSourceId}/rotation`)
        .send({ previousSecretEnvVar: PREV_ENV, validForHours: 1 });
      expect(noAuth.status).toBe(401);

      // Invalid validForHours
      for (const badHours of [0, -1, 169, 1.5, '24']) {
        const res = await request
          .post(`/api/sources/${simSourceId}/rotation`)
          .set(AUTH)
          .send({ previousSecretEnvVar: PREV_ENV, validForHours: badHours });
        expect(res.status).toBe(400);
        expect(res.body.error).toBe('INVALID_PAYLOAD');
      }

      // Invalid previousSecretEnvVar
      const badName = await request
        .post(`/api/sources/${simSourceId}/rotation`)
        .set(AUTH)
        .send({ previousSecretEnvVar: 'bad-lowercase', validForHours: 2 });
      expect(badName.status).toBe(400);
      expect(badName.body.error).toBe('INVALID_PAYLOAD');

      // Missing previous secret
      const missPrev = await request
        .post(`/api/sources/${simSourceId}/rotation`)
        .set(AUTH)
        .send({ previousSecretEnvVar: MISSING_ENV, validForHours: 2 });
      expect(missPrev.status).toBe(400);
      expect(missPrev.body.error).toBe('SECRET_NOT_CONFIGURED');
      expect(JSON.stringify(missPrev.body)).not.toContain(MISSING_ENV);

      // Missing current secret
      delete process.env[CUR_ENV];
      const missCur = await request
        .post(`/api/sources/${simSourceId}/rotation`)
        .set(AUTH)
        .send({ previousSecretEnvVar: PREV_ENV, validForHours: 2 });
      expect(missCur.status).toBe(400);
      expect(missCur.body.error).toBe('SECRET_NOT_CONFIGURED');
      expect(JSON.stringify(missCur.body)).not.toContain(CUR_ENV);
      process.env[CUR_ENV] = CUR_VAL;

      // Too short previous secret
      const shortPrev = await request
        .post(`/api/sources/${simSourceId}/rotation`)
        .set(AUTH)
        .send({ previousSecretEnvVar: SHORT_ENV, validForHours: 2 });
      expect(shortPrev.status).toBe(400);
      expect(shortPrev.body.error).toBe('SECRET_TOO_SHORT');
      expect(JSON.stringify(shortPrev.body)).not.toContain(SHORT_ENV);
      expect(JSON.stringify(shortPrev.body)).not.toContain(SHORT_VAL);

      // Too short current secret
      process.env[CUR_ENV] = SHORT_VAL;
      const shortCur = await request
        .post(`/api/sources/${simSourceId}/rotation`)
        .set(AUTH)
        .send({ previousSecretEnvVar: PREV_ENV, validForHours: 2 });
      expect(shortCur.status).toBe(400);
      expect(shortCur.body.error).toBe('SECRET_TOO_SHORT');
      expect(JSON.stringify(shortCur.body)).not.toContain(CUR_ENV);
      process.env[CUR_ENV] = CUR_VAL;

      // Identical values across two env vars
      const sameRes = await request
        .post(`/api/sources/${simSourceId}/rotation`)
        .set(AUTH)
        .send({ previousSecretEnvVar: SAME_ENV, validForHours: 2 });
      expect(sameRes.status).toBe(400);
      expect(sameRes.body.error).toBe('SECRETS_IDENTICAL');
      expect(JSON.stringify(sameRes.body)).not.toContain(SAME_ENV);
      expect(JSON.stringify(sameRes.body)).not.toContain(CUR_VAL);

      // Start valid rotation, then second start returns 409 ROTATION_ACTIVE
      const ok = await request
        .post(`/api/sources/${simSourceId}/rotation`)
        .set(AUTH)
        .send({ previousSecretEnvVar: PREV_ENV, validForHours: 2 });
      expect(ok.status).toBe(200);

      const conflict = await request
        .post(`/api/sources/${simSourceId}/rotation`)
        .set(AUTH)
        .send({ previousSecretEnvVar: PREV_ENV, validForHours: 2 });
      expect(conflict.status).toBe(409);
      expect(conflict.body.error).toBe('ROTATION_ACTIVE');
    });

    it('rejects reserved platform env var names and names not ending in _SECRET without echoing', async () => {
      for (const badPrev of [
        'ADMIN_API_TOKEN',
        'MONGODB_URI',
        'OUTGOING_SECRETS_KEY',
        'OUTGOING_SIGNING_SECRET',
        'PREV_WITHOUT_SUFFIX',
      ]) {
        const res = await request
          .post(`/api/sources/${simSourceId}/rotation`)
          .set(AUTH)
          .send({ previousSecretEnvVar: badPrev, validForHours: 2 });
        expect(res.status, `expected 400 for ${badPrev}`).toBe(400);
        expect(res.body.error).toBe('INVALID_PAYLOAD');
        expect(JSON.stringify(res.body)).not.toContain(badPrev);
      }
    });

    it('allows only one winner on concurrent POST /api/sources/:id/rotation race', async () => {
      const [r1, r2] = await Promise.all([
        request
          .post(`/api/sources/${simSourceId}/rotation`)
          .set(AUTH)
          .send({ previousSecretEnvVar: PREV_ENV, validForHours: 4 }),
        request
          .post(`/api/sources/${simSourceId}/rotation`)
          .set(AUTH)
          .send({ previousSecretEnvVar: PREV_ENV, validForHours: 4 }),
      ]);
      const statuses = [r1.status, r2.status].sort((a, b) => a - b);
      expect(statuses).toEqual([200, 409]);
      const conflict = r1.status === 409 ? r1 : r2;
      expect(conflict.body.error).toBe('ROTATION_ACTIVE');
    });

    it('respects ROTATION_MAX_HOURS cap from config', async () => {
      const cappedReq = supertest(buildApp({ ROTATION_MAX_HOURS: 12 }));
      const over = await cappedReq
        .post(`/api/sources/${simSourceId}/rotation`)
        .set(AUTH)
        .send({ previousSecretEnvVar: PREV_ENV, validForHours: 13 });
      expect(over.status).toBe(400);
      expect(over.body.error).toBe('INVALID_PAYLOAD');
    });

    it('ends rotation immediately (emergency revoke) and is idempotent', async () => {
      await request
        .post(`/api/sources/${simSourceId}/rotation`)
        .set(AUTH)
        .send({ previousSecretEnvVar: PREV_ENV, validForHours: 24 });

      const end1 = await request.post(`/api/sources/${simSourceId}/rotation/end`).set(AUTH);
      expect(end1.status).toBe(200);
      expect(end1.body.rotation).toEqual({
        active: false,
        validUntil: null,
        previousSecretLastUsedAt: null,
      });

      const doc = await db.collection('sources').findOne({ _id: simSourceId });
      expect(doc.previousSecretEnvVar).toBeUndefined();
      expect(doc.previousSecretValidUntil).toBeUndefined();
      expect(doc.previousSecretLastUsedAt).toBeUndefined();

      // Idempotent second call
      const end2 = await request.post(`/api/sources/${simSourceId}/rotation/end`).set(AUTH);
      expect(end2.status).toBe(200);
      expect(end2.body.rotation.active).toBe(false);

      const audit = await db.collection('audit_log').find({ action: 'source.rotation_ended' }).toArray();
      expect(audit.length).toBeGreaterThanOrEqual(1);
      expect(audit[0].actor).toBe('human:admin');
      expect(JSON.stringify(audit)).not.toContain(PREV_ENV);
      expect(JSON.stringify(audit)).not.toContain(PREV_VAL);

      // Previous secret now rejected immediately
      const body = JSON.stringify({ event: 'payment.created', orderId: 'revoked-1' });
      const ts = String(clockMs);
      const deliveryId = 'rot_revoked_001';
      const ingestRes = await request
        .post(`/ingest/${SIM_SLUG}`)
        .set({
          'content-type': 'application/json',
          'x-gateway-signature': signGeneric(PREV_VAL, ts, deliveryId, body),
          'x-gateway-timestamp': ts,
          'x-gateway-delivery-id': deliveryId,
        })
        .send(body);
      expect(ingestRes.status).toBe(401);
      expect(ingestRes.body.error).toBe('SIGNATURE_INVALID');
    });
  });

  describe('Ingest route rotation behaviour', () => {
    it('accepts current and previous within window, stores verifiedWith, rejects previous after expiry with same 401', async () => {
      await request
        .post(`/api/sources/${simSourceId}/rotation`)
        .set(AUTH)
        .send({ previousSecretEnvVar: PREV_ENV, validForHours: 1 });

      // 1. Current secret
      const body1 = JSON.stringify({ event: 'payment.created', orderId: 'rot-cur-1' });
      const ts1 = String(clockMs);
      const id1 = 'rot_cur_evt_001';
      const res1 = await request
        .post(`/ingest/${SIM_SLUG}`)
        .set({
          'content-type': 'application/json',
          'x-gateway-signature': signGeneric(CUR_VAL, ts1, id1, body1),
          'x-gateway-timestamp': ts1,
          'x-gateway-delivery-id': id1,
        })
        .send(body1);
      expect(res1.status).toBe(200);
      const ev1 = await db.collection('events').findOne({ eventId: id1 });
      expect(ev1.verifiedWith).toBe('current');

      // 2. Previous secret inside window
      const body2 = JSON.stringify({ event: 'payment.created', orderId: 'rot-prev-1' });
      const ts2 = String(clockMs);
      const id2 = 'rot_prev_evt_001';
      const res2 = await request
        .post(`/ingest/${SIM_SLUG}`)
        .set({
          'content-type': 'application/json',
          'x-gateway-signature': signGeneric(PREV_VAL, ts2, id2, body2),
          'x-gateway-timestamp': ts2,
          'x-gateway-delivery-id': id2,
        })
        .send(body2);
      expect(res2.status).toBe(200);
      const ev2 = await db.collection('events').findOne({ eventId: id2 });
      expect(ev2.verifiedWith).toBe('previous');

      // 3. Advance injectable clock past validUntil -> same 401 as bad signature
      clockMs += 2 * 3600_000;
      const body3 = JSON.stringify({ event: 'payment.created', orderId: 'rot-exp-1' });
      const ts3 = String(clockMs);
      const id3 = 'rot_exp_evt_001';
      const expiredRes = await request
        .post(`/ingest/${SIM_SLUG}`)
        .set({
          'content-type': 'application/json',
          'x-gateway-signature': signGeneric(PREV_VAL, ts3, id3, body3),
          'x-gateway-timestamp': ts3,
          'x-gateway-delivery-id': id3,
        })
        .send(body3);

      const badRes = await request
        .post(`/ingest/${SIM_SLUG}`)
        .set({
          'content-type': 'application/json',
          'x-gateway-signature': signGeneric('bad-secret-value-for-comparison-0000000', ts3, 'rot_bad_evt_001', body3),
          'x-gateway-timestamp': ts3,
          'x-gateway-delivery-id': 'rot_bad_evt_001',
        })
        .send(body3);

      expect(expiredRes.status).toBe(401);
      expect(expiredRes.body.error).toBe(badRes.body.error);
      expect(expiredRes.body.message).toBe(badRes.body.message);
      expect(await db.collection('events').findOne({ eventId: id3 })).toBeNull();
    });

    it('accepts GitHub ingest with previous secret within window and records verifiedWith=previous', async () => {
      await request
        .post(`/api/sources/${ghSourceId}/rotation`)
        .set(AUTH)
        .send({ previousSecretEnvVar: PREV_ENV, validForHours: 1 });

      const body = JSON.stringify({ ref: 'refs/heads/main', after: 'gh-rot-1' });
      const res = await request
        .post(`/ingest/${GH_SLUG}`)
        .set({
          'content-type': 'application/json',
          'x-hub-signature-256': signGithub(PREV_VAL, body),
          'x-github-delivery': 'gh-rot-deliv-1',
          'x-github-event': 'push',
        })
        .send(body);
      expect(res.status).toBe(200);
      const ev = await db.collection('events').findOne({ eventId: 'gh-rot-deliv-1' });
      expect(ev.verifiedWith).toBe('previous');
    });

    it('silently ignores rotation if previous env var is missing or <32 bytes while current still works', async () => {
      // Directly set a previousSecretEnvVar that is missing
      await db.collection('sources').updateOne(
        { _id: simSourceId },
        {
          $set: {
            previousSecretEnvVar: MISSING_ENV,
            previousSecretValidUntil: new Date(clockMs + 3600_000),
          },
        }
      );

      const body = JSON.stringify({ event: 'payment.created', orderId: 'miss-prev-1' });
      const ts = String(clockMs);
      const resCur = await request
        .post(`/ingest/${SIM_SLUG}`)
        .set({
          'content-type': 'application/json',
          'x-gateway-signature': signGeneric(CUR_VAL, ts, 'rot_miss_cur_01', body),
          'x-gateway-timestamp': ts,
          'x-gateway-delivery-id': 'rot_miss_cur_01',
        })
        .send(body);
      expect(resCur.status).toBe(200);

      // Now set short previous env var
      await db.collection('sources').updateOne(
        { _id: simSourceId },
        { $set: { previousSecretEnvVar: SHORT_ENV } }
      );
      const resShort = await request
        .post(`/ingest/${SIM_SLUG}`)
        .set({
          'content-type': 'application/json',
          'x-gateway-signature': signGeneric(SHORT_VAL, ts, 'rot_short_prev_1', body),
          'x-gateway-timestamp': ts,
          'x-gateway-delivery-id': 'rot_short_prev_1',
        })
        .send(body);
      expect(resShort.status).toBe(401);
      expect(resShort.body.error).toBe('SIGNATURE_INVALID');
    });

    it('throttles previousSecretLastUsedAt updates to at most once per 60 seconds', async () => {
      await request
        .post(`/api/sources/${simSourceId}/rotation`)
        .set(AUTH)
        .send({ previousSecretEnvVar: PREV_ENV, validForHours: 2 });

      const sourcesColl = db.collection('sources');
      const origCollection = db.collection.bind(db);
      const updateSpy = vi.spyOn(sourcesColl, 'updateOne');
      vi.spyOn(db, 'collection').mockImplementation((name) => {
        if (name === 'sources') return sourcesColl;
        return origCollection(name);
      });

      const sendWithPrev = (id) => {
        const body = JSON.stringify({ event: 'payment.created', orderId: id });
        const ts = String(clockMs);
        return request
          .post(`/ingest/${SIM_SLUG}`)
          .set({
            'content-type': 'application/json',
            'x-gateway-signature': signGeneric(PREV_VAL, ts, id, body),
            'x-gateway-timestamp': ts,
            'x-gateway-delivery-id': id,
          })
          .send(body);
      };

      const firstTime = clockMs;
      expect((await sendWithPrev('rot_thr_evt_001')).status).toBe(200);
      expect(updateSpy).toHaveBeenCalledTimes(1);
      let srcDoc = await sourcesColl.findOne({ _id: simSourceId });
      expect(new Date(srcDoc.previousSecretLastUsedAt).getTime()).toBe(firstTime);

      // 30s later -> throttled, NO extra write
      clockMs = firstTime + 30_000;
      expect((await sendWithPrev('rot_thr_evt_002')).status).toBe(200);
      expect(updateSpy).toHaveBeenCalledTimes(1);
      srcDoc = await sourcesColl.findOne({ _id: simSourceId });
      expect(new Date(srcDoc.previousSecretLastUsedAt).getTime()).toBe(firstTime);

      // 61s after first -> allowed, writes again
      clockMs = firstTime + 61_000;
      expect((await sendWithPrev('rot_thr_evt_003')).status).toBe(200);
      expect(updateSpy).toHaveBeenCalledTimes(2);
      srcDoc = await sourcesColl.findOne({ _id: simSourceId });
      expect(new Date(srcDoc.previousSecretLastUsedAt).getTime()).toBe(firstTime + 61_000);
    });
  });
});
