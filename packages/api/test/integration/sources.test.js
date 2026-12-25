/**
 * packages/api/test/integration/sources.test.js
 * Integration tests for POST/PATCH/DELETE /api/sources and POST /api/schemas (D39).
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { MongoClient } from 'mongodb';
import { randomBytes } from 'node:crypto';
import request from 'supertest';
import { createApp } from '../../src/server.js';
import { createIndexes, decryptOutgoingSecret } from '@hookmend/common';

const ADMIN_TOKEN = 'test-sources-token';
const AUTH = { Authorization: `Bearer ${ADMIN_TOKEN}` };
const SECRETS_KEY = randomBytes(32).toString('base64');

let replSet;
let mongoClient;
let db;
let app;

const queue = {
  enqueue: async () => ({ id: 'mock-job' }),
  close: async () => {},
  getQueue: () => ({ getJobCounts: async () => ({}) }),
};

beforeAll(async () => {
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const uri = replSet.getUri();
  mongoClient = new MongoClient(uri);
  await mongoClient.connect();
  db = mongoClient.db('test_sources');
  await createIndexes(db);

  const config = {
    NODE_ENV: 'test',
    ADMIN_API_TOKEN: ADMIN_TOKEN,
    MONGODB_URI: uri,
    REDIS_URL: 'redis://localhost:6379',
    QUEUE_PREFIX: 'hookmend-test-sources',
    MAX_SCHEMA_BYTES: 102400,
    REPLAY_MAX_EVENTS: 1000,
    SSE_HEARTBEAT_MS: 25000,
    MAX_SSE_CLIENTS: 20,
    ENABLE_SIMULATOR_API: false,
    SIMULATOR_SOURCES: 'sim-payments',
    DASHBOARD_ORIGINS: 'http://localhost:5173',
    ALLOW_PRIVATE_DOWNSTREAM: false,
    OUTGOING_SECRETS_KEY: SECRETS_KEY,
  };

  app = createApp({ db, queue, config });
}, 30000);

afterAll(async () => {
  await mongoClient.close();
  await replSet.stop();
}, 15000);

beforeEach(async () => {
  await db.collection('sources').deleteMany({});
  await db.collection('schemas').deleteMany({});
  await db.collection('audit_log').deleteMany({});
});

describe('POST /api/sources', () => {
  it('creates a source with valid fields', async () => {
    const res = await request(app)
      .post('/api/sources')
      .set(AUTH)
      .send({
        slug: 'my-webhook',
        name: 'My Webhook',
        adapter: 'generic-hmac',
        secretEnvVar: 'MY_SECRET',
        downstreamUrl: 'https://api.example.com/receive',
      });
    expect(res.status).toBe(201);
    expect(res.body.slug).toBe('my-webhook');
    expect(res.body).not.toHaveProperty('secretEnvVar');
    expect(res.body.active).toBe(true);
  });

  it('returns 409 SLUG_EXISTS for duplicate slug', async () => {
    const body = {
      slug: 'dup-slug',
      name: 'Dup',
      adapter: 'generic-hmac',
      secretEnvVar: 'DUP_SECRET',
      downstreamUrl: 'https://api.example.com/recv',
    };
    await request(app).post('/api/sources').set(AUTH).send(body);
    const res = await request(app).post('/api/sources').set(AUTH).send(body);
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('SLUG_EXISTS');
  });

  it('rejects invalid slug (uppercase)', async () => {
    const res = await request(app)
      .post('/api/sources')
      .set(AUTH)
      .send({
        slug: 'My-Webhook',
        name: 'n',
        adapter: 'generic-hmac',
        secretEnvVar: 'MY_SECRET',
        downstreamUrl: 'https://api.example.com/recv',
      });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('INVALID_PAYLOAD');
  });

  it('rejects invalid slug starting with hyphen', async () => {
    const res = await request(app)
      .post('/api/sources')
      .set(AUTH)
      .send({
        slug: '-bad',
        name: 'n',
        adapter: 'generic-hmac',
        secretEnvVar: 'MY_SECRET',
        downstreamUrl: 'https://api.example.com/recv',
      });
    expect(res.status).toBe(400);
  });

  it('rejects unknown adapter', async () => {
    const res = await request(app)
      .post('/api/sources')
      .set(AUTH)
      .send({
        slug: 'valid-slug',
        name: 'n',
        adapter: 'stripe',
        secretEnvVar: 'MY_SECRET',
        downstreamUrl: 'https://api.example.com/recv',
      });
    expect(res.status).toBe(400);
  });

  it('rejects invalid secretEnvVar (lowercase)', async () => {
    const res = await request(app)
      .post('/api/sources')
      .set(AUTH)
      .send({
        slug: 'valid-slug',
        name: 'n',
        adapter: 'generic-hmac',
        secretEnvVar: 'my_secret',
        downstreamUrl: 'https://api.example.com/recv',
      });
    expect(res.status).toBe(400);
  });

  it('rejects 169.254.x.x downstreamUrl always', async () => {
    const res = await request(app)
      .post('/api/sources')
      .set(AUTH)
      .send({
        slug: 'link-local',
        name: 'n',
        adapter: 'generic-hmac',
        secretEnvVar: 'MY_SECRET',
        downstreamUrl: 'http://169.254.169.254/metadata',
      });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('INVALID_URL');
  });

  it('rejects metadata.google.internal always', async () => {
    const res = await request(app)
      .post('/api/sources')
      .set(AUTH)
      .send({
        slug: 'gcp-meta',
        name: 'n',
        adapter: 'generic-hmac',
        secretEnvVar: 'MY_SECRET',
        downstreamUrl: 'http://metadata.google.internal/computeMetadata/',
      });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('INVALID_URL');
  });

  it('creates audit log entry source.created', async () => {
    await request(app)
      .post('/api/sources')
      .set(AUTH)
      .send({
        slug: 'audit-test',
        name: 'Audit Test',
        adapter: 'generic-hmac',
        secretEnvVar: 'AUDIT_SECRET',
        downstreamUrl: 'https://api.example.com/recv',
      });
    const audit = await db.collection('audit_log').findOne({ action: 'source.created' });
    expect(audit).not.toBeNull();
    expect(audit.actor).toBe('human:admin');
  });
});

describe('PATCH /api/sources/:id', () => {
  it('updates name and downstreamUrl', async () => {
    const create = await request(app)
      .post('/api/sources')
      .set(AUTH)
      .send({
        slug: 'patch-me',
        name: 'Original',
        adapter: 'generic-hmac',
        secretEnvVar: 'PATCH_SECRET',
        downstreamUrl: 'https://api.example.com/orig',
      });
    const id = create.body._id || create.body.id;

    // Get the actual _id from DB
    const src = await db.collection('sources').findOne({ slug: 'patch-me' });
    const sid = src._id.toString();

    const res = await request(app)
      .patch(`/api/sources/${sid}`)
      .set(AUTH)
      .send({ name: 'Updated Name', downstreamUrl: 'https://api.example.com/new' });
    expect(res.status).toBe(200);
    expect(res.body.name).toBe('Updated Name');
  });

  it('soft-deletes via active=false', async () => {
    await request(app)
      .post('/api/sources')
      .set(AUTH)
      .send({
        slug: 'deactivate-me',
        name: 'Active',
        adapter: 'generic-hmac',
        secretEnvVar: 'ACT_SECRET',
        downstreamUrl: 'https://api.example.com/recv',
      });
    const src = await db.collection('sources').findOne({ slug: 'deactivate-me' });
    const sid = src._id.toString();

    const res = await request(app)
      .patch(`/api/sources/${sid}`)
      .set(AUTH)
      .send({ active: false });
    expect(res.status).toBe(200);
    expect(res.body.active).toBe(false);
  });
});

describe('DELETE /api/sources/:id', () => {
  it('soft-deletes the source (sets active=false)', async () => {
    await request(app)
      .post('/api/sources')
      .set(AUTH)
      .send({
        slug: 'del-me',
        name: 'Delete Me',
        adapter: 'generic-hmac',
        secretEnvVar: 'DEL_SECRET',
        downstreamUrl: 'https://api.example.com/recv',
      });
    const src = await db.collection('sources').findOne({ slug: 'del-me' });
    const sid = src._id.toString();

    const res = await request(app).delete(`/api/sources/${sid}`).set(AUTH);
    expect(res.status).toBe(200);
    const updated = await db.collection('sources').findOne({ slug: 'del-me' });
    expect(updated.active).toBe(false);
  });
});

describe('POST /api/schemas', () => {
  const VALID_SCHEMA = {
    $schema: 'http://json-schema.org/draft-07/schema#',
    type: 'object',
    required: ['event'],
    properties: { event: { type: 'string' } },
  };

  async function createSource() {
    await request(app)
      .post('/api/sources')
      .set(AUTH)
      .send({
        slug: 'schema-src',
        name: 'Schema Source',
        adapter: 'generic-hmac',
        secretEnvVar: 'SCHEMA_SECRET',
        downstreamUrl: 'https://api.example.com/recv',
      });
    const src = await db.collection('sources').findOne({ slug: 'schema-src' });
    return src._id.toString();
  }

  it('creates a schema (version 1, active true) for a new source+eventType pair', async () => {
    const sourceId = await createSource();
    const res = await request(app)
      .post('/api/schemas')
      .set(AUTH)
      .send({ sourceId, eventType: 'payment.created', schema: VALID_SCHEMA });
    expect(res.status).toBe(201);
    expect(res.body.version).toBe(1);
    expect(res.body.active).toBe(true);
    expect(res.body.activatedBy).toBe('human:admin');
  });

  it('returns 409 SCHEMA_EXISTS if schema already exists for same pair', async () => {
    const sourceId = await createSource();
    await request(app)
      .post('/api/schemas')
      .set(AUTH)
      .send({ sourceId, eventType: 'payment.created', schema: VALID_SCHEMA });

    const res = await request(app)
      .post('/api/schemas')
      .set(AUTH)
      .send({ sourceId, eventType: 'payment.created', schema: VALID_SCHEMA });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('SCHEMA_EXISTS');
  });

  it('returns 400 INVALID_SCHEMA for non-object schema', async () => {
    const sourceId = await createSource();
    const res = await request(app)
      .post('/api/schemas')
      .set(AUTH)
      .send({ sourceId, eventType: 'payment.created', schema: 'not-an-object' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('INVALID_SCHEMA');
  });

  it('returns 400 INVALID_SCHEMA for schema that fails Ajv compile', async () => {
    const sourceId = await createSource();
    const res = await request(app)
      .post('/api/schemas')
      .set(AUTH)
      .send({
        sourceId,
        eventType: 'payment.created',
        schema: { type: 'object', properties: { x: { type: 'invalid-type-xyz' } } },
      });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('INVALID_SCHEMA');
  });

  it('returns 400 INVALID_SCHEMA when schema uses lookahead pattern or patternProperties unsupported by re2js', async () => {
    const sourceId = await createSource();
    const res1 = await request(app)
      .post('/api/schemas')
      .set(AUTH)
      .send({
        sourceId,
        eventType: 'payment.lookahead',
        schema: { type: 'object', properties: { code: { type: 'string', pattern: '^(?=a)a$' } } },
      });
    expect(res1.status).toBe(400);
    expect(res1.body.error).toBe('INVALID_SCHEMA');

    const res2 = await request(app)
      .post('/api/schemas')
      .set(AUTH)
      .send({
        sourceId,
        eventType: 'payment.patprops_lookahead',
        schema: { type: 'object', patternProperties: { '^(?!bad)': { type: 'string' } } },
      });
    expect(res2.status).toBe(400);
    expect(res2.body.error).toBe('INVALID_SCHEMA');
  });
});

describe('GET /api/events/:id/raw-hash', () => {
  it('returns the rawBodyHash for an event', async () => {
    const res = await db.collection('events').insertOne({
      eventId: 'evt-hash-1',
      status: 'received',
      rawBodyHash: 'sha256:abc123',
      receivedAt: new Date(),
      payload: { x: 1 },
    });
    const id = res.insertedId.toString();

    const r = await request(app).get(`/api/events/${id}/raw-hash`).set(AUTH);
    expect(r.status).toBe(200);
    expect(r.body.rawBodyHash).toBe('sha256:abc123');
  });

  it('returns 404 for unknown event id', async () => {
    const r = await request(app)
      .get('/api/events/000000000000000000000001/raw-hash')
      .set(AUTH);
    expect(r.status).toBe(404);
  });
});

describe('Per-source outgoing signing secret API', () => {
  it('generates an encrypted outgoing secret once on create and hides it on GET and PATCH', async () => {
    const res = await request(app)
      .post('/api/sources')
      .set(AUTH)
      .send({
        slug: 'per-source-a',
        name: 'Per Source A',
        adapter: 'generic-hmac',
        secretEnvVar: 'INGEST_A_SECRET',
        downstreamUrl: 'https://api.example.com/a',
        generateOutgoingSecret: true,
      });

    expect(res.status).toBe(201);
    expect(res.body.hasOutgoingSecret).toBe(true);
    expect(res.body.outgoingSecret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(res.body).not.toHaveProperty('outgoingSecretEnc');
    expect(res.body).not.toHaveProperty('secretEnvVar');

    const stored = await db.collection('sources').findOne({ slug: 'per-source-a' });
    expect(stored.outgoingSecretEnc).toBeDefined();
    expect(stored.outgoingSecretEnc.v).toBe(1);
    expect(decryptOutgoingSecret(stored.outgoingSecretEnc, SECRETS_KEY)).toBe(res.body.outgoingSecret);

    const listRes = await request(app).get('/api/sources').set(AUTH);
    expect(listRes.status).toBe(200);
    const listed = listRes.body.find((s) => s.slug === 'per-source-a');
    expect(listed.hasOutgoingSecret).toBe(true);
    expect(listed).not.toHaveProperty('outgoingSecret');
    expect(listed).not.toHaveProperty('outgoingSecretEnc');

    const getRes = await request(app).get(`/api/sources/${stored._id.toString()}`).set(AUTH);
    expect(getRes.status).toBe(200);
    expect(getRes.body.hasOutgoingSecret).toBe(true);
    expect(getRes.body).not.toHaveProperty('outgoingSecret');
    expect(getRes.body).not.toHaveProperty('outgoingSecretEnc');

    const patchRes = await request(app)
      .patch(`/api/sources/${stored._id.toString()}`)
      .set(AUTH)
      .send({ name: 'Per Source A Renamed' });
    expect(patchRes.status).toBe(200);
    expect(patchRes.body.hasOutgoingSecret).toBe(true);
    expect(patchRes.body).not.toHaveProperty('outgoingSecret');
    expect(patchRes.body).not.toHaveProperty('outgoingSecretEnc');

    const audit = await db.collection('audit_log').findOne({ action: 'source.created' });
    expect(JSON.stringify(audit)).not.toContain(res.body.outgoingSecret);
  });

  it('rotates an outgoing secret by slug, requires auth, rejects bad slugs, and hides secret from audit log', async () => {
    await request(app)
      .post('/api/sources')
      .set(AUTH)
      .send({
        slug: 'rotate-me',
        name: 'Rotate Me',
        adapter: 'generic-hmac',
        secretEnvVar: 'ROTATE_SECRET',
        downstreamUrl: 'https://api.example.com/r',
      });

    const getBefore = await request(app).get('/api/sources?slug=rotate-me').set(AUTH);
    expect(getBefore.body[0].hasOutgoingSecret).toBe(false);

    const unauth = await request(app).post('/api/sources/rotate-me/outgoing-secret/rotate');
    expect(unauth.status).toBe(401);

    const badSlug = await request(app)
      .post('/api/sources/BAD_SLUG!/outgoing-secret/rotate')
      .set(AUTH);
    expect(badSlug.status).toBe(400);

    const missing = await request(app)
      .post('/api/sources/does-not-exist/outgoing-secret/rotate')
      .set(AUTH);
    expect(missing.status).toBe(404);

    const rot1 = await request(app)
      .post('/api/sources/rotate-me/outgoing-secret/rotate')
      .set(AUTH);
    expect(rot1.status).toBe(200);
    expect(rot1.body.slug).toBe('rotate-me');
    expect(rot1.body.hasOutgoingSecret).toBe(true);
    expect(rot1.body.outgoingSecret).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const rot2 = await request(app)
      .post('/api/sources/rotate-me/outgoing-secret/rotate')
      .set(AUTH);
    expect(rot2.status).toBe(200);
    expect(rot2.body.outgoingSecret).not.toBe(rot1.body.outgoingSecret);

    const stored = await db.collection('sources').findOne({ slug: 'rotate-me' });
    expect(decryptOutgoingSecret(stored.outgoingSecretEnc, SECRETS_KEY)).toBe(rot2.body.outgoingSecret);

    const auditLogs = await db.collection('audit_log').find({ action: 'source.outgoing_secret_rotated' }).toArray();
    expect(auditLogs).toHaveLength(2);
    expect(JSON.stringify(auditLogs)).not.toContain(rot1.body.outgoingSecret);
    expect(JSON.stringify(auditLogs)).not.toContain(rot2.body.outgoingSecret);
  });

  it('rejects non-boolean generateOutgoingSecret and fails closed when OUTGOING_SECRETS_KEY is missing or invalid', async () => {
    const nonBool = await request(app)
      .post('/api/sources')
      .set(AUTH)
      .send({
        slug: 'bad-bool',
        name: 'Bad Bool',
        adapter: 'generic-hmac',
        secretEnvVar: 'BAD_BOOL_SECRET',
        downstreamUrl: 'https://api.example.com/b',
        generateOutgoingSecret: 'yes',
      });
    expect(nonBool.status).toBe(400);

    const noKeyApp = createApp({
      db,
      queue,
      config: {
        NODE_ENV: 'test',
        ADMIN_API_TOKEN: ADMIN_TOKEN,
        OUTGOING_SECRETS_KEY: '',
        ALLOW_PRIVATE_DOWNSTREAM: false,
      },
    });
    const noKeyRes = await request(noKeyApp)
      .post('/api/sources')
      .set(AUTH)
      .send({
        slug: 'no-key-src',
        name: 'No Key',
        adapter: 'generic-hmac',
        secretEnvVar: 'NO_KEY_SECRET',
        downstreamUrl: 'https://api.example.com/nk',
        generateOutgoingSecret: true,
      });
    expect(noKeyRes.status).toBe(500);
    expect(noKeyRes.body.error).toBe('OUTGOING_SECRETS_KEY_INVALID');
    expect(await db.collection('sources').findOne({ slug: 'no-key-src' })).toBeNull();
  });

  it('rejects reserved platform env var names and names not ending with _SECRET without echoing the name', async () => {
    for (const badEnv of [
      'ADMIN_API_TOKEN',
      'MONGODB_URI',
      'REDIS_URL',
      'OUTGOING_SECRETS_KEY',
      'OUTGOING_SIGNING_SECRET',
      'GEMINI_API_KEY',
      'MY_SECRET_NAME',
      'LOWER_secret',
    ]) {
      const res = await request(app)
        .post('/api/sources')
        .set(AUTH)
        .send({
          slug: 'reserved-env-src',
          name: 'Reserved Env Source',
          adapter: 'generic-hmac',
          secretEnvVar: badEnv,
          downstreamUrl: 'https://api.example.com/hook',
        });
      expect(res.status, `expected 400 for ${badEnv}`).toBe(400);
      expect(res.body.error).toBe('INVALID_PAYLOAD');
      expect(JSON.stringify(res.body)).not.toContain(badEnv);
    }

    // Valid source webhook secret names remain allowed
    for (const [slug, okEnv] of [
      ['valid-gh-env', 'GITHUB_WEBHOOK_SECRET'],
      ['valid-sim-env', 'SIM_WEBHOOK_SECRET'],
      ['valid-rp-env', 'RAYSPAY_INGEST_SECRET'],
    ]) {
      const ok = await request(app)
        .post('/api/sources')
        .set(AUTH)
        .send({
          slug,
          name: slug,
          adapter: 'generic-hmac',
          secretEnvVar: okEnv,
          downstreamUrl: 'https://api.example.com/hook',
        });
      expect(ok.status, `expected 201 for ${okEnv}`).toBe(201);
    }
  });

  it('fails closed on POST /api/sources/:slug/outgoing-secret/rotate when OUTGOING_SECRETS_KEY is missing or invalid', async () => {
    await request(app)
      .post('/api/sources')
      .set(AUTH)
      .send({
        slug: 'rot-key-check',
        name: 'Rot Key Check',
        adapter: 'generic-hmac',
        secretEnvVar: 'ROT_KEY_CHECK_SECRET',
        downstreamUrl: 'https://api.example.com/rk',
      });

    for (const badKey of ['', 'not-valid-base64!!!']) {
      const badApp = createApp({
        db,
        queue,
        config: {
          NODE_ENV: 'test',
          ADMIN_API_TOKEN: ADMIN_TOKEN,
          OUTGOING_SECRETS_KEY: badKey,
          ALLOW_PRIVATE_DOWNSTREAM: false,
        },
      });
      const res = await request(badApp)
        .post('/api/sources/rot-key-check/outgoing-secret/rotate')
        .set(AUTH);
      expect(res.status).toBe(500);
      expect(res.body.error).toBe('OUTGOING_SECRETS_KEY_INVALID');
    }

    const stored = await db.collection('sources').findOne({ slug: 'rot-key-check' });
    expect(stored.outgoingSecretEnc).toBeUndefined();
  });

  it('PATCH /api/sources/:id ignores injected secret and rotation fields', async () => {
    const createRes = await request(app)
      .post('/api/sources')
      .set(AUTH)
      .send({
        slug: 'patch-guard',
        name: 'Patch Guard',
        adapter: 'generic-hmac',
        secretEnvVar: 'PATCH_GUARD_SECRET',
        downstreamUrl: 'https://api.example.com/pg',
      });
    const id = createRes.body._id;
    const future = new Date(Date.now() + 86_400_000).toISOString();

    const patchRes = await request(app)
      .patch(`/api/sources/${id}`)
      .set(AUTH)
      .send({
        name: 'Patch Guard Renamed',
        secretEnvVar: 'ADMIN_API_TOKEN',
        previousSecretEnvVar: 'MONGODB_URI',
        previousSecretValidUntil: future,
        outgoingSecretEnc: { v: 1, iv: 'a', tag: 'b', ct: 'c' },
      });

    expect(patchRes.status).toBe(200);
    expect(patchRes.body.name).toBe('Patch Guard Renamed');
    expect(patchRes.body.hasOutgoingSecret).toBe(false);
    expect(patchRes.body.rotation.active).toBe(false);

    const stored = await db.collection('sources').findOne({ slug: 'patch-guard' });
    expect(stored.secretEnvVar).toBe('PATCH_GUARD_SECRET');
    expect(stored.previousSecretEnvVar).toBeUndefined();
    expect(stored.previousSecretValidUntil).toBeUndefined();
    expect(stored.outgoingSecretEnc).toBeUndefined();
  });
});
