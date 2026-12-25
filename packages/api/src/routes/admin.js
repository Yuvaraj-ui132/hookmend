/**
 * routes/admin.js — Admin REST API (mounted under /api).
 *
 * Exposes sources, events, schemas, proposals, quarantine, audit log, and manual requeue.
 * Protected by Bearer token authentication.
 */

import { Router } from 'express';
import { ObjectId } from 'mongodb';
import { AppError } from '../middleware/errorHandler.js';
import { createAdminAuthMiddleware } from '../middleware/adminAuth.js';
import {
  writeAuditLog, replayEvents, QUEUE_NAMES,
  validateDownstreamUrl, buildPaymentEvent, signGenericHmac, createAjv,
  generateOutgoingSecret, encryptOutgoingSecret, parseOutgoingSecretsKey,
} from '@hookmend/common';
import logger from '../logger.js';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';

// Slug validation: /^[a-z0-9][a-z0-9-]{1,40}$/
const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,40}$/;
// SecretEnvVar: /^[A-Z][A-Z0-9_]{2,63}$/
const SECRET_ENV_RE = /^[A-Z][A-Z0-9_]{2,63}$/;
const VALID_ADAPTERS = new Set(['github', 'generic-hmac']);
const MIN_ROTATION_SECRET_BYTES = 32;
const MAX_ROTATION_HOURS_CAP = 168;

function resolveNowMs(config) {
  if (typeof config?.now === 'function') {
    const v = config.now();
    return v instanceof Date ? v.getTime() : Number(v);
  }
  return Date.now();
}

function getRotationMaxHours(config) {
  const raw = config?.ROTATION_MAX_HOURS;
  if (Number.isInteger(raw) && raw >= 1) {
    return Math.min(raw, MAX_ROTATION_HOURS_CAP);
  }
  return MAX_ROTATION_HOURS_CAP;
}

function isRotationActive(doc, nowMs) {
  if (!doc?.previousSecretEnvVar || !doc?.previousSecretValidUntil) return false;
  const ms = new Date(doc.previousSecretValidUntil).getTime();
  return Number.isFinite(ms) && ms > nowMs;
}

export const SOURCE_PUBLIC_PROJECTION = {
  secretEnvVar: 0,
  previousSecretEnvVar: 0,
  outgoingSecretEnc: 0,
};

function serializeSource(doc, nowMs = Date.now()) {
  if (!doc) return doc;
  const {
    secretEnvVar: _secretEnvVar,
    outgoingSecretEnc,
    previousSecretEnvVar,
    _hasPreviousSecret,
    hasOutgoingSecret,
    previousSecretValidUntil,
    previousSecretLastUsedAt,
    ...rest
  } = doc;

  const validUntilDate = previousSecretValidUntil ? new Date(previousSecretValidUntil) : null;
  const validUntilValid = validUntilDate && Number.isFinite(validUntilDate.getTime()) ? validUntilDate : null;
  const lastUsedDate = previousSecretLastUsedAt ? new Date(previousSecretLastUsedAt) : null;
  const lastUsedValid = lastUsedDate && Number.isFinite(lastUsedDate.getTime()) ? lastUsedDate : null;
  const hasPrev =
    typeof _hasPreviousSecret === 'boolean' ? _hasPreviousSecret : Boolean(previousSecretEnvVar);
  const active = Boolean(hasPrev && validUntilValid && validUntilValid.getTime() > nowMs);

  return {
    ...rest,
    hasOutgoingSecret:
      typeof hasOutgoingSecret === 'boolean' ? hasOutgoingSecret : Boolean(outgoingSecretEnc),
    rotation: {
      active,
      validUntil: validUntilValid ? validUntilValid.toISOString() : null,
      previousSecretLastUsedAt: lastUsedValid ? lastUsedValid.toISOString() : null,
    },
  };
}

async function findPublicSources(db, filter, nowMs) {
  const docs = await db
    .collection('sources')
    .aggregate([
      { $match: filter },
      {
        $addFields: {
          hasOutgoingSecret: {
            $cond: [{ $ifNull: ['$outgoingSecretEnc', false] }, true, false],
          },
          _hasPreviousSecret: {
            $cond: [{ $ifNull: ['$previousSecretEnvVar', false] }, true, false],
          },
        },
      },
      { $project: SOURCE_PUBLIC_PROJECTION },
    ])
    .toArray();
  return docs.map((doc) => serializeSource(doc, nowMs));
}

async function findPublicSource(db, filter, nowMs) {
  const docs = await findPublicSources(db, filter, nowMs);
  return docs[0] || null;
}

function getOutgoingSecretsKey(config) {
  const raw = config?.OUTGOING_SECRETS_KEY ?? process.env.OUTGOING_SECRETS_KEY;
  try {
    parseOutgoingSecretsKey(raw);
    return raw;
  } catch {
    throw new AppError(
      'OUTGOING_SECRETS_KEY_INVALID',
      'OUTGOING_SECRETS_KEY must be configured as a valid 32-byte base64 key',
      500
    );
  }
}

function parseObjectId(id) {
  if (!id || typeof id !== 'string' || !ObjectId.isValid(id)) {
    throw new AppError('INVALID_ID', 'Invalid resource identifier', 400);
  }
  return new ObjectId(id);
}

export function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function assertPlainQueryParams(query) {
  for (const [key, val] of Object.entries(query || {})) {
    if (key.includes('[') || key.includes(']') || key.startsWith('$') || typeof val !== 'string') {
      throw new AppError('INVALID_QUERY', `Invalid query parameter '${key}'`, 400);
    }
  }
}

function getQueryString(query, key) {
  const val = query?.[key];
  if (val === undefined) return undefined;
  if (typeof val !== 'string') {
    throw new AppError('INVALID_QUERY', `Query parameter '${key}' must be a string`, 400);
  }
  return val;
}

function parsePagination(query, defaultLimit = 50) {
  const pageRaw = getQueryString(query, 'page');
  const limitRaw = getQueryString(query, 'limit');
  const parsedPage = pageRaw !== undefined ? parseInt(pageRaw, 10) : 1;
  const parsedLimit = limitRaw !== undefined ? parseInt(limitRaw, 10) : defaultLimit;
  const page = Number.isFinite(parsedPage) ? Math.max(parsedPage, 1) : 1;
  const clampedDefault = Math.min(Math.max(defaultLimit, 1), 100);
  const limit = Number.isFinite(parsedLimit)
    ? Math.min(Math.max(parsedLimit, 1), 100)
    : clampedDefault;
  return { page, limit, skip: (page - 1) * limit };
}

function buildSearchRegex(term) {
  const trimmed = term.trim();
  if (!trimmed) return null;
  if (trimmed.length > 200) {
    throw new AppError('INVALID_QUERY', 'Search query exceeds maximum length of 200 characters', 400);
  }
  return { $regex: escapeRegex(trimmed), $options: 'i' };
}

export function createAdminRouter({ db, queue, config = {}, sseClientCount = () => 0, watcher = null }) {
  const router = Router();
  const auth = createAdminAuthMiddleware(config);

  router.use(auth);
  router.use((req, _res, next) => {
    try {
      assertPlainQueryParams(req.query);
      next();
    } catch (err) {
      next(err);
    }
  });

  // ── Quarantine Groups (D30) ────────────────────────────────────────────────
  router.get('/quarantine', async (req, res, next) => {
    try {
      const pipeline = [
        { $match: { status: 'quarantined' } },
        {
          $group: {
            _id: '$driftFingerprint',
            sourceId: { $first: '$sourceId' },
            eventType: { $first: '$eventType' },
            count: { $sum: 1 },
            firstSeen: { $min: '$receivedAt' },
            lastSeen: { $max: '$receivedAt' },
            proposalId: { $first: '$proposalId' },
          },
        },
        {
          $project: {
            _id: 0,
            driftFingerprint: '$_id',
            sourceId: 1,
            eventType: 1,
            count: 1,
            firstSeen: 1,
            lastSeen: 1,
            proposalId: 1,
          },
        },
        { $sort: { lastSeen: -1 } },
      ];

      const groups = await db.collection('events').aggregate(pipeline).toArray();
      res.json(groups);
    } catch (err) {
      next(err);
    }
  });

  // ── Proposals (D30) ───────────────────────────────────────────────────────
  router.get('/proposals', async (req, res, next) => {
    try {
      const { page, limit, skip } = parsePagination(req.query, 50);

      const status = getQueryString(req.query, 'status');
      const sourceId = getQueryString(req.query, 'sourceId');
      const sourceSlug = getQueryString(req.query, 'sourceSlug');
      const eventType = getQueryString(req.query, 'eventType');
      const search = getQueryString(req.query, 'search') ?? getQueryString(req.query, 'q');

      const filter = {};
      if (status) {
        filter.status = status;
      }
      if (sourceId) {
        const sId = ObjectId.isValid(sourceId) ? new ObjectId(sourceId) : sourceId;
        filter.sourceId = { $in: [sId, sourceId] };
      } else if (sourceSlug) {
        const matchedSource = await db.collection('sources').findOne(
          { slug: sourceSlug },
          { projection: { _id: 1 } }
        );
        filter.sourceId = matchedSource ? matchedSource._id : { $in: [] };
      }
      if (eventType) {
        filter.eventType = eventType;
      }
      if (search !== undefined) {
        const pattern = buildSearchRegex(search);
        if (pattern) {
          filter.$or = [{ eventType: pattern }, { driftFingerprint: pattern }];
        }
      }
      const total = await db.collection('proposals').countDocuments(filter);
      const items = await db
        .collection('proposals')
        .find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .toArray();

      res.json({
        items,
        page,
        limit,
        total,
      });
    } catch (err) {
      next(err);
    }
  });

  router.get('/proposals/:id', async (req, res, next) => {
    try {
      const _id = parseObjectId(req.params.id);
      const proposal = await db.collection('proposals').findOne({ _id });
      if (!proposal) {
        throw new AppError('NOT_FOUND', 'Proposal not found', 404);
      }
      res.json(proposal);
    } catch (err) {
      next(err);
    }
  });

  router.patch('/proposals/:id', async (req, res, next) => {
    try {
      const _id = parseObjectId(req.params.id);
      const proposal = await db.collection('proposals').findOne({ _id });
      if (!proposal) {
        throw new AppError('NOT_FOUND', 'Proposal not found', 404);
      }

      if (proposal.status !== 'pending_review') {
        throw new AppError(
          'INVALID_STATE',
          `Cannot edit proposal in '${proposal.status}' state (must be 'pending_review')`,
          409
        );
      }

      const { proposedSchema } = req.body;
      if (!proposedSchema || typeof proposedSchema !== 'object' || Array.isArray(proposedSchema)) {
        throw new AppError('INVALID_SCHEMA', 'proposedSchema must be an object', 400);
      }

      // Check Ajv compilation
      const ajv = createAjv();
      try {
        ajv.compile(proposedSchema);
      } catch (compileErr) {
        throw new AppError('INVALID_SCHEMA', `Invalid schema: ${compileErr.message}`, 400);
      }

      // Re-run replay validation against quarantined events
      const replayResults = await replayEvents({
        db,
        sourceId: proposal.sourceId,
        eventType: proposal.eventType,
        driftFingerprint: proposal.driftFingerprint,
        schema: proposedSchema,
        max: config.REPLAY_MAX_EVENTS || 1000,
      });

      const now = new Date();
      await db.collection('proposals').updateOne(
        { _id },
        {
          $set: {
            proposedSchema,
            replayResults,
            editedByHuman: true,
            updatedAt: now,
          },
        }
      );

      await writeAuditLog(db, {
        actor: 'admin',
        action: 'proposal.patched',
        entityType: 'proposal',
        entityId: _id,
        detail: {
          editedByHuman: true,
          passed: replayResults.passed,
          failed: replayResults.failed,
        },
        timestamp: now,
      });

      const updated = await db.collection('proposals').findOne({ _id });
      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

  router.post('/proposals/:id/approve', async (req, res, next) => {
    try {
      const _id = parseObjectId(req.params.id);
      const proposal = await db.collection('proposals').findOne({ _id });
      if (!proposal) {
        throw new AppError('NOT_FOUND', 'Proposal not found', 404);
      }

      if (proposal.status !== 'pending_review') {
        throw new AppError(
          'INVALID_STATE',
          `Cannot approve proposal in '${proposal.status}' state (must be 'pending_review')`,
          409
        );
      }

      if (!proposal.proposedSchema) {
        throw new AppError('NEEDS_SCHEMA', 'Proposal has no proposed schema to activate', 409);
      }

      // Pre-check active schema version (stale base check)
      const activeSchema = await db.collection('schemas').findOne({
        sourceId: proposal.sourceId,
        eventType: proposal.eventType,
        active: true,
      });

      if (activeSchema && activeSchema.version !== proposal.baseSchemaVersion) {
        throw new AppError(
          'STALE_BASE',
          `Active schema version (${activeSchema.version}) differs from base schema version (${proposal.baseSchemaVersion})`,
          409
        );
      }

      // Pre-check replay unless allowPartial is true
      const replay = await replayEvents({
        db,
        sourceId: proposal.sourceId,
        eventType: proposal.eventType,
        driftFingerprint: proposal.driftFingerprint,
        schema: proposal.proposedSchema,
        max: config.REPLAY_MAX_EVENTS || 1000,
      });

      if (replay.failed > 0 && !req.body?.allowPartial) {
        throw new AppError(
          'REPLAY_FAILURES',
          `Proposed schema has ${replay.failed} replay failure(s) and allowPartial was not set`,
          409
        );
      }

      const client = db.client || db._client;
      const session = client && typeof client.startSession === 'function' ? client.startSession() : null;

      const now = new Date();
      let newSchemaVersion = 2;
      let requeuedCount = 0;

      const executeApproval = async (sess) => {
        const opts = sess ? { session: sess } : {};

        // In-transaction re-verification
        const currProposal = await db.collection('proposals').findOne({ _id, status: 'pending_review' }, opts);
        if (!currProposal) {
          throw new AppError('INVALID_STATE', 'Proposal was already approved or rejected', 409);
        }

        const currActive = await db.collection('schemas').findOne(
          { sourceId: proposal.sourceId, eventType: proposal.eventType, active: true },
          opts
        );

        if (currActive && currActive.version !== proposal.baseSchemaVersion) {
          throw new AppError('STALE_BASE', 'Active schema version has changed', 409);
        }

        // Deactivate current active schema
        await db.collection('schemas').updateMany(
          { sourceId: proposal.sourceId, eventType: proposal.eventType, active: true },
          { $set: { active: false, updatedAt: now } },
          opts
        );

        newSchemaVersion = (currActive?.version || proposal.baseSchemaVersion || 1) + 1;

        // Insert new active schema
        await db.collection('schemas').insertOne(
          {
            sourceId: proposal.sourceId,
            eventType: proposal.eventType,
            version: newSchemaVersion,
            active: true,
            activatedBy: 'admin',
            activatedAt: now,
            schema: proposal.proposedSchema,
            proposalId: _id,
            createdAt: now,
            updatedAt: now,
          },
          opts
        );

        // Mark proposal approved
        await db.collection('proposals').updateOne(
          { _id },
          {
            $set: {
              status: 'approved',
              approvedBy: 'admin',
              approvedAt: now,
              activatedSchemaVersion: newSchemaVersion,
              updatedAt: now,
            },
          },
          opts
        );

        // Mark quarantined events requeue_pending
        const updateEventsRes = await db.collection('events').updateMany(
          {
            sourceId: proposal.sourceId,
            eventType: proposal.eventType,
            driftFingerprint: proposal.driftFingerprint,
            status: 'quarantined',
          },
          {
            $set: {
              status: 'requeue_pending',
              schemaVersion: newSchemaVersion,
              updatedAt: now,
            },
            $inc: { requeueSeq: 1 },
          },
          opts
        );

        requeuedCount = updateEventsRes.modifiedCount;

        // Write audit log inside transaction
        await writeAuditLog(
          db,
          {
            actor: 'admin',
            action: 'schema.activated',
            entityType: 'schema',
            entityId: `${proposal.sourceId}:${proposal.eventType}:v${newSchemaVersion}`,
            detail: {
              newSchemaVersion,
              proposalId: _id,
            },
            timestamp: now,
          },
          opts
        );

        await writeAuditLog(
          db,
          {
            actor: 'admin',
            action: 'proposal.approved',
            entityType: 'proposal',
            entityId: _id,
            detail: {
              newSchemaVersion,
              requeuedCount,
            },
            timestamp: now,
          },
          opts
        );
      };

      if (session) {
        try {
          await session.withTransaction(async () => {
            await executeApproval(session);
          });
        } finally {
          await session.endSession();
        }
      } else {
        await executeApproval(null);
      }

      // Best-effort enqueue of requeued events
      if (queue) {
        const requeuedEvents = await db
          .collection('events')
          .find({
            sourceId: proposal.sourceId,
            eventType: proposal.eventType,
            driftFingerprint: proposal.driftFingerprint,
            status: 'requeue_pending',
          })
          .toArray();

        for (const evt of requeuedEvents) {
          queue
            .enqueue(
              QUEUE_NAMES.PROCESS_EVENT,
              'process-event',
              {
                eventObjectId: evt._id.toString(),
                eventId: evt.eventId,
                sourceId: evt.sourceId?.toString(),
                eventType: evt.eventType,
              },
              { jobId: `${evt._id}_rq${evt.requeueSeq || 1}` }
            )
            .catch((enqErr) => {
              logger.error({ err: enqErr, eventId: evt.eventId }, 'Requeue best-effort enqueue failed');
            });
        }
      }

      res.json({
        ok: true,
        newSchemaVersion,
        requeuedEvents: requeuedCount,
      });
    } catch (err) {
      next(err);
    }
  });

  router.post('/proposals/:id/reject', async (req, res, next) => {
    try {
      const _id = parseObjectId(req.params.id);
      const proposal = await db.collection('proposals').findOne({ _id });
      if (!proposal) {
        throw new AppError('NOT_FOUND', 'Proposal not found', 404);
      }

      if (proposal.status !== 'pending_review') {
        throw new AppError(
          'INVALID_STATE',
          `Cannot reject proposal in '${proposal.status}' state (must be 'pending_review')`,
          409
        );
      }

      const note = req.body?.note;
      if (note != null && typeof note !== 'string') {
        throw new AppError('INVALID_PAYLOAD', 'note must be a string', 400);
      }

      const now = new Date();
      await db.collection('proposals').updateOne(
        { _id },
        {
          $set: {
            status: 'rejected',
            rejectedBy: 'admin',
            rejectedAt: now,
            rejectionNote: note || null,
            updatedAt: now,
          },
        }
      );

      await writeAuditLog(db, {
        actor: 'admin',
        action: 'proposal.rejected',
        entityType: 'proposal',
        entityId: _id,
        detail: {
          note: note || null,
        },
        timestamp: now,
      });

      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  router.post('/proposals/reanalyze', async (req, res, next) => {
    try {
      const { sourceId, eventType, driftFingerprint } = req.body || {};
      if (
        typeof sourceId !== 'string' || !sourceId ||
        typeof eventType !== 'string' || !eventType ||
        typeof driftFingerprint !== 'string' || !driftFingerprint
      ) {
        throw new AppError('INVALID_PAYLOAD', 'sourceId, eventType, and driftFingerprint must be non-empty strings', 400);
      }

      const sId = ObjectId.isValid(sourceId) ? new ObjectId(sourceId) : sourceId;

      const existing = await db.collection('proposals').findOne({
        sourceId: { $in: [sId, sourceId] },
        eventType,
        driftFingerprint,
        status: 'pending_review',
      });

      if (existing) {
        throw new AppError('INVALID_STATE', 'A proposal is already pending review for this drift', 409);
      }

      const jobId = `drift_${driftFingerprint}_m_${randomUUID()}`;

      if (queue) {
        await queue.enqueue(
          QUEUE_NAMES.ANALYZE_DRIFT,
          'analyze-drift',
          {
            driftFingerprint,
            sourceId: sourceId.toString(),
            eventType,
            triggerEventId: 'manual',
          },
          { jobId }
        );
      }

      res.status(202).json({ ok: true, status: 'accepted', jobId });
    } catch (err) {
      next(err);
    }
  });

  // ── Sources ──────────────────────────────────────────────────────────────
  router.get('/sources', async (req, res, next) => {
    try {
      const filter = {};
      const slug = getQueryString(req.query, 'slug') ?? getQueryString(req.query, 'sourceSlug');
      const search = getQueryString(req.query, 'search') ?? getQueryString(req.query, 'q');
      if (slug) filter.slug = slug;
      if (search !== undefined) {
        const pattern = buildSearchRegex(search);
        if (pattern) {
          filter.$or = [{ slug: pattern }, { name: pattern }];
        }
      }

      const sources = await findPublicSources(db, filter, resolveNowMs(config));
      res.json(sources);
    } catch (err) {
      next(err);
    }
  });

  router.get('/sources/:id', async (req, res, next) => {
    try {
      const _id = parseObjectId(req.params.id);
      const source = await findPublicSource(db, { _id }, resolveNowMs(config));

      if (!source) {
        throw new AppError('NOT_FOUND', 'Source not found', 404);
      }
      res.json(source);
    } catch (err) {
      next(err);
    }
  });

  // ── Events ───────────────────────────────────────────────────────────────
  router.get('/events', async (req, res, next) => {
    try {
      const { page, limit, skip } = parsePagination(req.query, 50);

      const status = getQueryString(req.query, 'status');
      const sourceId = getQueryString(req.query, 'sourceId');
      const sourceSlug = getQueryString(req.query, 'sourceSlug');
      const eventType = getQueryString(req.query, 'eventType');
      const search = getQueryString(req.query, 'search') ?? getQueryString(req.query, 'q');

      const filter = {};
      if (status) filter.status = status;
      if (sourceId) filter.sourceId = parseObjectId(sourceId);
      if (sourceSlug) filter.sourceSlug = sourceSlug;
      if (eventType) filter.eventType = eventType;
      if (search !== undefined) {
        const pattern = buildSearchRegex(search);
        if (pattern) {
          filter.$or = [{ eventId: pattern }, { eventType: pattern }, { sourceSlug: pattern }];
        }
      }

      const total = await db.collection('events').countDocuments(filter);
      const items = await db
        .collection('events')
        .find(filter)
        .sort({ receivedAt: -1 })
        .skip(skip)
        .limit(limit)
        .project({ payload: 0, headers: 0 })
        .toArray();

      res.json({
        items,
        page,
        limit,
        total,
      });
    } catch (err) {
      next(err);
    }
  });

  router.get('/events/:id', async (req, res, next) => {
    try {
      const _id = parseObjectId(req.params.id);
      const event = await db
        .collection('events')
        .findOne({ _id }, { projection: { payload: 0, headers: 0 } });
      if (!event) {
        throw new AppError('NOT_FOUND', 'Event not found', 404);
      }
      res.json(event);
    } catch (err) {
      next(err);
    }
  });

  // ── Schemas ──────────────────────────────────────────────────────────────
  router.get('/schemas', async (req, res, next) => {
    try {
      const sourceId = getQueryString(req.query, 'sourceId');
      const eventType = getQueryString(req.query, 'eventType');

      const filter = {};
      if (sourceId) filter.sourceId = parseObjectId(sourceId);
      if (eventType) filter.eventType = eventType;

      const schemas = await db
        .collection('schemas')
        .find(filter)
        .sort({ version: -1 })
        .toArray();
      res.json(schemas);
    } catch (err) {
      next(err);
    }
  });

  router.get('/schemas/:id', async (req, res, next) => {
    try {
      const _id = parseObjectId(req.params.id);
      const schema = await db.collection('schemas').findOne({ _id });
      if (!schema) {
        throw new AppError('NOT_FOUND', 'Schema not found', 404);
      }
      res.json(schema);
    } catch (err) {
      next(err);
    }
  });

  // ── Requeue Action ────────────────────────────────────────────────────────
  router.post('/events/:id/requeue', async (req, res, next) => {
    try {
      const _id = parseObjectId(req.params.id);
      const event = await db.collection('events').findOne({ _id });

      if (!event) {
        throw new AppError('NOT_FOUND', 'Event not found', 404);
      }

      if (event.status !== 'dead' && event.status !== 'failed') {
        throw new AppError(
          'INVALID_STATE',
          `Cannot requeue event in '${event.status}' state (must be 'dead' or 'failed')`,
          409
        );
      }

      const newSeq = (event.requeueSeq || 0) + 1;
      const now = new Date();

      await db.collection('events').updateOne(
        { _id },
        {
          $set: {
            status: 'requeue_pending',
            requeueSeq: newSeq,
            updatedAt: now,
          },
          $unset: { expireAt: '' },
        }
      );

      await writeAuditLog(db, {
        actor: 'admin',
        action: 'event.requeued',
        entityType: 'event',
        entityId: _id,
        detail: { requeueSeq: newSeq, previousStatus: event.status },
        timestamp: now,
      });

      // Best-effort immediate enqueue (reconciliation acts as backup)
      if (queue) {
        queue
          .enqueue(
            QUEUE_NAMES.PROCESS_EVENT,
            'process-event',
            {
              eventObjectId: _id.toString(),
              eventId: event.eventId,
              sourceId: event.sourceId?.toString(),
              eventType: event.eventType,
            },
            { jobId: `${_id}_rq${newSeq}` }
          )
          .catch((enqErr) => {
            logger.error({ err: enqErr, eventId: event.eventId }, 'Requeue best-effort enqueue failed');
          });
      }

      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  // ── Audit Log (D30) ───────────────────────────────────────────────────────
  router.get('/audit', async (req, res, next) => {
    try {
      const entityType = getQueryString(req.query, 'entityType');
      const action = getQueryString(req.query, 'action');
      const actor = getQueryString(req.query, 'actor');

      const filter = {};
      if (entityType) filter.entityType = entityType;
      if (action) filter.action = action;
      if (actor) filter.actor = actor;

      const { limit } = parsePagination(req.query, 100);

      const items = await db
        .collection('audit_log')
        .find(filter)
        .sort({ timestamp: -1 })
        .limit(limit)
        .toArray();

      res.json(items);
    } catch (err) {
      next(err);
    }
  });

  // ── Stats (D38) ────────────────────────────────────────────────────────────
  // Simple in-memory 5-second cache
  let statsCache = null;
  let statsCacheAt = 0;
  const STATS_TTL_MS = 5000;

  router.get('/stats', async (req, res, next) => {
    try {
      const now = Date.now();
      if (statsCache && now - statsCacheAt < STATS_TTL_MS) {
        return res.json(statsCache);
      }

      // byStatus counts
      const statusCounts = await db.collection('events').aggregate([
        { $group: { _id: '$status', count: { $sum: 1 } } },
      ]).toArray();

      const byStatus = {
        received: 0,
        processing: 0,
        delivered: 0,
        quarantined: 0,
        failed: 0,
        dead: 0,
        requeue_pending: 0,
      };
      for (const { _id, count } of statusCounts) {
        if (_id in byStatus) byStatus[_id] = count;
      }

      // last24h: 24 hourly buckets
      const since = new Date(now - 24 * 60 * 60 * 1000);
      const hourlyRaw = await db.collection('events').aggregate([
        { $match: { receivedAt: { $gte: since } } },
        {
          $group: {
            _id: {
              $dateToString: { format: '%Y-%m-%dT%H:00:00.000Z', date: '$receivedAt' },
            },
            received: { $sum: 1 },
          },
        },
      ]).toArray();

      const hourlyMap = new Map(hourlyRaw.map((e) => [e._id, e.received]));
      const last24h = [];
      for (let h = 23; h >= 0; h--) {
        const d = new Date(now - h * 60 * 60 * 1000);
        const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}T${String(d.getUTCHours()).padStart(2, '0')}:00:00.000Z`;
        last24h.push({ hour: key, received: hourlyMap.get(key) || 0 });
      }

      // Queue job counts
      async function getQueueCounts(queueName) {
        try {
          const q = queue && typeof queue.getQueue === 'function' ? queue.getQueue(queueName) : null;
          if (!q) return { waiting: 0, active: 0, delayed: 0, failed: 0 };
          const counts = await q.getJobCounts('waiting', 'active', 'delayed', 'failed');
          return {
            waiting: counts.waiting || 0,
            active: counts.active || 0,
            delayed: counts.delayed || 0,
            failed: counts.failed || 0,
          };
        } catch {
          return { waiting: 0, active: 0, delayed: 0, failed: 0 };
        }
      }

      const [processEventCounts, analyzeDriftCounts] = await Promise.all([
        getQueueCounts(QUEUE_NAMES.PROCESS_EVENT),
        getQueueCounts(QUEUE_NAMES.ANALYZE_DRIFT),
      ]);

      const pendingProposals = await db.collection('proposals').countDocuments({ status: 'pending_review' });

      statsCache = {
        byStatus,
        last24h,
        queues: {
          processEvent: processEventCounts,
          analyzeDrift: analyzeDriftCounts,
        },
        pendingProposals,
        sseClients: sseClientCount(),
      };
      statsCacheAt = now;

      res.json(statsCache);
    } catch (err) {
      next(err);
    }
  });

  // ── POST /api/sources (D39) ────────────────────────────────────────────────
  router.post('/sources', async (req, res, next) => {
    try {
      const { slug, name, adapter, secretEnvVar, downstreamUrl, generateOutgoingSecret: shouldGenerate } = req.body || {};

      // Validate slug
      if (typeof slug !== 'string' || !SLUG_RE.test(slug)) {
        throw new AppError('INVALID_PAYLOAD',
          'slug must match /^[a-z0-9][a-z0-9-]{1,40}$/', 400);
      }
      // Validate adapter
      if (typeof adapter !== 'string' || !VALID_ADAPTERS.has(adapter)) {
        throw new AppError('INVALID_PAYLOAD',
          `adapter must be one of: ${[...VALID_ADAPTERS].join(', ')}`, 400);
      }
      // Validate secretEnvVar
      if (typeof secretEnvVar !== 'string' || !SECRET_ENV_RE.test(secretEnvVar)) {
        throw new AppError('INVALID_PAYLOAD',
          'secretEnvVar must match /^[A-Z][A-Z0-9_]{2,63}$/', 400);
      }
      // Validate name
      if (!name || typeof name !== 'string' || name.length > 100) {
        throw new AppError('INVALID_PAYLOAD', 'name is required and must be <= 100 chars', 400);
      }
      // Validate optional generateOutgoingSecret flag
      if (shouldGenerate !== undefined && typeof shouldGenerate !== 'boolean') {
        throw new AppError('INVALID_PAYLOAD', 'generateOutgoingSecret must be a boolean', 400);
      }
      // Validate downstreamUrl
      const urlErr = validateDownstreamUrl(downstreamUrl, config);
      if (urlErr) {
        throw new AppError('INVALID_URL', urlErr, 400);
      }

      // Check duplicate slug
      const existing = await db.collection('sources').findOne({ slug });
      if (existing) {
        throw new AppError('SLUG_EXISTS', `A source with slug "${slug}" already exists`, 409);
      }

      let plaintextOutgoingSecret = null;
      let outgoingSecretEnc = null;
      if (shouldGenerate === true) {
        const keyRaw = getOutgoingSecretsKey(config);
        plaintextOutgoingSecret = generateOutgoingSecret();
        outgoingSecretEnc = encryptOutgoingSecret(plaintextOutgoingSecret, keyRaw);
      }

      const now = new Date();
      const doc = {
        slug,
        name,
        adapter,
        secretEnvVar,
        downstreamUrl,
        active: true,
        createdAt: now,
        updatedAt: now,
      };
      if (outgoingSecretEnc) {
        doc.outgoingSecretEnc = outgoingSecretEnc;
      }
      const result = await db.collection('sources').insertOne(doc);

      await writeAuditLog(db, {
        actor: 'human:admin',
        action: 'source.created',
        entityType: 'source',
        entityId: result.insertedId,
        detail: { slug, name, adapter, hasOutgoingSecret: Boolean(outgoingSecretEnc) },
        timestamp: now,
      });

      const responseBody = await findPublicSource(db, { _id: result.insertedId }, resolveNowMs(config));
      if (plaintextOutgoingSecret !== null) {
        responseBody.outgoingSecret = plaintextOutgoingSecret;
      }

      res.status(201).json(responseBody);
    } catch (err) {
      next(err);
    }
  });

  // ── POST /api/sources/:id/rotation (D59) ──────────────────────────────────
  router.post('/sources/:id/rotation', async (req, res, next) => {
    try {
      const _id = parseObjectId(req.params.id);
      const { previousSecretEnvVar, validForHours } = req.body || {};

      if (typeof previousSecretEnvVar !== 'string' || !SECRET_ENV_RE.test(previousSecretEnvVar)) {
        throw new AppError(
          'INVALID_PAYLOAD',
          'previousSecretEnvVar must match /^[A-Z][A-Z0-9_]{2,63}$/',
          400
        );
      }

      const maxHours = getRotationMaxHours(config);
      if (
        typeof validForHours !== 'number' ||
        !Number.isInteger(validForHours) ||
        validForHours < 1 ||
        validForHours > maxHours
      ) {
        throw new AppError(
          'INVALID_PAYLOAD',
          `validForHours must be an integer between 1 and ${maxHours}`,
          400
        );
      }

      const source = await db.collection('sources').findOne({ _id });
      if (!source) {
        throw new AppError('NOT_FOUND', 'Source not found', 404);
      }

      const nowMs = resolveNowMs(config);
      const now = new Date(nowMs);

      if (isRotationActive(source, nowMs)) {
        throw new AppError('ROTATION_ACTIVE', 'A secret rotation is already active for this source', 409);
      }

      const currentSecret = process.env[source.secretEnvVar];
      const previousSecret = process.env[previousSecretEnvVar];

      if (typeof currentSecret !== 'string' || currentSecret.length === 0) {
        throw new AppError('SECRET_NOT_CONFIGURED', 'Current secret is not configured', 400);
      }
      if (typeof previousSecret !== 'string' || previousSecret.length === 0) {
        throw new AppError('SECRET_NOT_CONFIGURED', 'Previous secret is not configured', 400);
      }
      if (Buffer.byteLength(currentSecret, 'utf8') < MIN_ROTATION_SECRET_BYTES) {
        throw new AppError('SECRET_TOO_SHORT', 'Current secret must be at least 32 bytes', 400);
      }
      if (Buffer.byteLength(previousSecret, 'utf8') < MIN_ROTATION_SECRET_BYTES) {
        throw new AppError('SECRET_TOO_SHORT', 'Previous secret must be at least 32 bytes', 400);
      }

      const curHash = createHash('sha256').update(currentSecret, 'utf8').digest();
      const prevHash = createHash('sha256').update(previousSecret, 'utf8').digest();
      if (timingSafeEqual(curHash, prevHash)) {
        throw new AppError('SECRETS_IDENTICAL', 'Current and previous secrets must differ', 400);
      }

      const validUntil = new Date(nowMs + validForHours * 3600_000);
      const updateRes = await db.collection('sources').updateOne(
        {
          _id,
          $or: [
            { previousSecretValidUntil: { $exists: false } },
            { previousSecretValidUntil: null },
            { previousSecretValidUntil: { $lte: now } },
          ],
        },
        {
          $set: {
            previousSecretEnvVar,
            previousSecretValidUntil: validUntil,
            updatedAt: now,
          },
          $unset: {
            previousSecretLastUsedAt: '',
          },
        }
      );

      if (updateRes.matchedCount === 0) {
        throw new AppError('ROTATION_ACTIVE', 'A secret rotation is already active for this source', 409);
      }

      await writeAuditLog(db, {
        actor: 'human:admin',
        action: 'source.rotation_started',
        entityType: 'source',
        entityId: _id,
        detail: { validForHours },
        timestamp: now,
      });

      const updated = await findPublicSource(db, { _id }, nowMs);
      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

  // ── POST /api/sources/:id/rotation/end (D59) ──────────────────────────────
  router.post('/sources/:id/rotation/end', async (req, res, next) => {
    try {
      const _id = parseObjectId(req.params.id);
      const source = await db.collection('sources').findOne({ _id });
      if (!source) {
        throw new AppError('NOT_FOUND', 'Source not found', 404);
      }

      const nowMs = resolveNowMs(config);
      const now = new Date(nowMs);
      const wasActive = isRotationActive(source, nowMs);

      await db.collection('sources').updateOne(
        { _id },
        {
          $unset: {
            previousSecretEnvVar: '',
            previousSecretValidUntil: '',
            previousSecretLastUsedAt: '',
          },
          $set: { updatedAt: now },
        }
      );

      await writeAuditLog(db, {
        actor: 'human:admin',
        action: 'source.rotation_ended',
        entityType: 'source',
        entityId: _id,
        detail: { wasActive },
        timestamp: now,
      });

      const updated = await findPublicSource(db, { _id }, nowMs);
      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

  // ── POST /api/sources/:slug/outgoing-secret/rotate ───────────────────────
  router.post('/sources/:slug/outgoing-secret/rotate', async (req, res, next) => {
    try {
      const { slug } = req.params;
      if (typeof slug !== 'string' || !SLUG_RE.test(slug)) {
        throw new AppError('INVALID_PAYLOAD',
          'slug must match /^[a-z0-9][a-z0-9-]{1,40}$/', 400);
      }

      const keyRaw = getOutgoingSecretsKey(config);
      const source = await db.collection('sources').findOne({ slug });
      if (!source) {
        throw new AppError('NOT_FOUND', 'Source not found', 404);
      }

      const outgoingSecret = generateOutgoingSecret();
      const outgoingSecretEnc = encryptOutgoingSecret(outgoingSecret, keyRaw);
      const now = new Date();

      await db.collection('sources').updateOne(
        { _id: source._id },
        { $set: { outgoingSecretEnc, updatedAt: now } }
      );

      await writeAuditLog(db, {
        actor: 'human:admin',
        action: 'source.outgoing_secret_rotated',
        entityType: 'source',
        entityId: source._id,
        detail: { slug },
        timestamp: now,
      });

      res.json({ slug, hasOutgoingSecret: true, outgoingSecret });
    } catch (err) {
      next(err);
    }
  });

  // ── PATCH /api/sources/:id (D39) ──────────────────────────────────────────
  router.patch('/sources/:id', async (req, res, next) => {
    try {
      const _id = parseObjectId(req.params.id);
      const source = await db.collection('sources').findOne({ _id });
      if (!source) {
        throw new AppError('NOT_FOUND', 'Source not found', 404);
      }

      const { name, downstreamUrl, active } = req.body || {};
      const $set = { updatedAt: new Date() };

      if (name !== undefined) {
        if (typeof name !== 'string' || name.length > 100) {
          throw new AppError('INVALID_PAYLOAD', 'name must be a string <= 100 chars', 400);
        }
        $set.name = name;
      }

      if (downstreamUrl !== undefined) {
        const urlErr = validateDownstreamUrl(downstreamUrl, config);
        if (urlErr) {
          throw new AppError('INVALID_URL', urlErr, 400);
        }
        $set.downstreamUrl = downstreamUrl;
      }

      if (active !== undefined) {
        $set.active = Boolean(active);
      }

      await db.collection('sources').updateOne({ _id }, { $set });

      await writeAuditLog(db, {
        actor: 'human:admin',
        action: active === false ? 'source.deactivated' : 'source.updated',
        entityType: 'source',
        entityId: _id,
        detail: $set,
        timestamp: $set.updatedAt,
      });

      const updated = await findPublicSource(db, { _id }, resolveNowMs(config));
      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

  // ── DELETE /api/sources/:id (D39) — soft delete ───────────────────────────
  router.delete('/sources/:id', async (req, res, next) => {
    try {
      const _id = parseObjectId(req.params.id);
      const source = await db.collection('sources').findOne({ _id });
      if (!source) {
        throw new AppError('NOT_FOUND', 'Source not found', 404);
      }

      const now = new Date();
      await db.collection('sources').updateOne({ _id }, { $set: { active: false, updatedAt: now } });

      await writeAuditLog(db, {
        actor: 'human:admin',
        action: 'source.deactivated',
        entityType: 'source',
        entityId: _id,
        detail: { slug: source.slug },
        timestamp: now,
      });

      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  // ── POST /api/schemas (D39) ───────────────────────────────────────────────
  router.post('/schemas', async (req, res, next) => {
    try {
      const { sourceId, eventType, schema } = req.body || {};

      if (typeof sourceId !== 'string' || !sourceId || typeof eventType !== 'string' || !eventType) {
        throw new AppError('INVALID_PAYLOAD', 'sourceId and eventType must be non-empty strings', 400);
      }

      if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
        throw new AppError('INVALID_SCHEMA', 'schema must be a JSON object', 400);
      }

      // Check schema byte size
      const schemaBytes = Buffer.byteLength(JSON.stringify(schema), 'utf8');
      if (schemaBytes > (config.MAX_SCHEMA_BYTES || 102400)) {
        throw new AppError('INVALID_SCHEMA', 'schema exceeds MAX_SCHEMA_BYTES', 400);
      }

      // Compile with Ajv
      const ajv = createAjv();
      try {
        ajv.compile(schema);
      } catch (compileErr) {
        throw new AppError('INVALID_SCHEMA', `Invalid schema: ${compileErr.message}`, 400);
      }

      const sId = ObjectId.isValid(sourceId) ? new ObjectId(sourceId) : sourceId;

      // Only create when no schema exists for this pair
      const existingSchema = await db.collection('schemas').findOne({
        sourceId: { $in: [sId, sourceId] },
        eventType,
      });
      if (existingSchema) {
        throw new AppError('SCHEMA_EXISTS',
          'A schema already exists for this source+eventType pair; use proposals to change it', 409);
      }

      const now = new Date();
      const result = await db.collection('schemas').insertOne({
        sourceId: sId,
        eventType,
        version: 1,
        active: true,
        activatedBy: 'human:admin',
        activatedAt: now,
        schema,
        createdAt: now,
        updatedAt: now,
      });

      await writeAuditLog(db, {
        actor: 'human:admin',
        action: 'schema.created',
        entityType: 'schema',
        entityId: result.insertedId,
        detail: { sourceId: sId.toString(), eventType, version: 1 },
        timestamp: now,
      });

      const created = await db.collection('schemas').findOne({ _id: result.insertedId });
      res.status(201).json(created);
    } catch (err) {
      next(err);
    }
  });

  // ── GET /api/events/:id/raw-hash (D39) ───────────────────────────────────
  router.get('/events/:id/raw-hash', async (req, res, next) => {
    try {
      const _id = parseObjectId(req.params.id);
      const event = await db.collection('events').findOne({ _id }, { projection: { rawBodyHash: 1 } });
      if (!event) {
        throw new AppError('NOT_FOUND', 'Event not found', 404);
      }
      res.json({ rawBodyHash: event.rawBodyHash || null });
    } catch (err) {
      next(err);
    }
  });

  // ── POST /api/simulate (D41) ──────────────────────────────────────────────
  router.post('/simulate', async (req, res, next) => {
    try {
      if (!config.ENABLE_SIMULATOR_API) {
        throw new AppError('NOT_FOUND', 'Simulator API is not enabled', 404);
      }

      const allowedSlugs = new Set(
        (config.SIMULATOR_SOURCES || 'sim-payments')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      );

      const {
        sourceSlug = 'sim-payments',
        count = 1,
        duplicates = 0,
        drift = 'none',
      } = req.body || {};

      // Validate slug against allow-list
      if (typeof sourceSlug !== 'string' || !allowedSlugs.has(sourceSlug)) {
        throw new AppError('FORBIDDEN', `sourceSlug "${String(sourceSlug)}" is not in SIMULATOR_SOURCES allow-list`, 403);
      }

      if (typeof drift !== 'string') {
        throw new AppError('INVALID_PAYLOAD', 'drift must be a string', 400);
      }

      // Validate count
      const numCount = parseInt(count, 10);
      if (isNaN(numCount) || numCount < 1 || numCount > 50) {
        throw new AppError('INVALID_PAYLOAD', 'count must be between 1 and 50', 400);
      }

      const numDuplicates = parseInt(duplicates, 10) || 0;
      if (numDuplicates < 0 || numDuplicates > numCount) {
        throw new AppError('INVALID_PAYLOAD', 'duplicates must be between 0 and count', 400);
      }

      // Look up source
      const source = await db.collection('sources').findOne({ slug: sourceSlug, active: true });
      if (!source) {
        throw new AppError('NOT_FOUND', `Active source "${sourceSlug}" not found`, 404);
      }

      const secret = process.env[source.secretEnvVar];
      if (!secret) {
        logger.error({ sourceSlug, requestId: req.requestId }, 'Simulator secret not configured for source');
        throw new AppError('INTERNAL_ERROR', 'Simulator secret not configured', 500);
      }

      const port = config.PORT || 3000;
      const ingestUrl = `http://127.0.0.1:${port}/ingest/${sourceSlug}`;

      // Build events
      const events = Array.from({ length: numCount }, () => ({
        deliveryId: randomUUID(),
        body: buildPaymentEvent({ drift }),
      }));

      const statuses = {};
      let accepted = 0;
      let deduplicated = 0;

      async function sendOne(body, deliveryId) {
        const ts = String(Date.now());
        const rawBody = JSON.stringify(body);
        const sig = signGenericHmac(secret, ts, rawBody, deliveryId);

        const r = await fetch(ingestUrl, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-gateway-signature': sig,
            'x-gateway-timestamp': ts,
            'x-gateway-delivery-id': deliveryId,
          },
          body: rawBody,
          signal: AbortSignal.timeout(10000),
        });
        const status = r.status;
        statuses[status] = (statuses[status] || 0) + 1;
        if (status === 200) {
          accepted++;
          const json = await r.json().catch(() => ({}));
          if (json.deduplicated) deduplicated++;
        } else {
          await r.body?.cancel?.().catch(() => {});
        }
      }

      // Send unique events
      for (const ev of events) {
        await sendOne(ev.body, ev.deliveryId);
      }

      // Send duplicates (reuse same deliveryId)
      for (let i = 0; i < numDuplicates && i < events.length; i++) {
        await sendOne(events[i].body, events[i].deliveryId);
      }

      res.json({
        sent: numCount + numDuplicates,
        accepted,
        deduplicated,
        statuses,
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
