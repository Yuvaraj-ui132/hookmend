/**
 * routes/ingest.js — POST /ingest/:sourceSlug
 *
 * Pipeline (per spec §7 + instructions):
 *  1  Rate limit (slug:ip key, trust proxy)
 *  2  Raw body (scoped, 413 on oversize)
 *  3  Find source by slug with active:true → 404 SOURCE_NOT_FOUND
 *  4  Secret from process.env[source.secretEnvVar] → 500 INTERNAL_ERROR (no var name leaked)
 *  5  adapter.verify → map errors to HTTP codes
 *  6  Parse JSON from raw buffer (after verify) → 400 INVALID_JSON
 *  7  eventType from adapter or body.event → 400 INVALID_PAYLOAD
 *  8  insertOne event (no expireAt field) → catch E11000 for dedup
 *  9  queue.enqueue (if throws: log + still return 200)
 * 10  return 200 { ok, eventId, deduplicated }
 */

import { Router } from 'express';
import { createHash } from 'node:crypto';
import { normalizeNodeEnv } from '@hookmend/common';
import { rawBodyMiddleware } from '../middleware/rawBody.js';
import { createRateLimiter, normalizeIpKey } from '../middleware/rateLimit.js';
import { AppError } from '../middleware/errorHandler.js';
import * as githubAdapter from '../adapters/github.js';
import * as genericHmacAdapter from '../adapters/generic-hmac.js';
import logger from '../logger.js';

// Header allow-list for storage — signature headers are NEVER stored
const ALLOWED_HEADERS = new Set([
  'x-request-id',
  'x-github-delivery',
  'x-github-event',
  'x-gateway-delivery-id',
  'x-gateway-timestamp',
  'content-type',
]);

const ADAPTERS = {
  github: githubAdapter,
  'generic-hmac': genericHmacAdapter,
};

const DANGEROUS_KEYS = new Set(['__proto__']);
const MAX_PAYLOAD_DEPTH = 20;
const MAX_IDENTIFIER_LENGTH = 200;
const MIN_PREVIOUS_SECRET_BYTES = 32;
const LAST_USED_THROTTLE_MS = 60_000;

function resolveClockMs(config) {
  if (typeof config?.now === 'function') {
    const v = config.now();
    return v instanceof Date ? v.getTime() : Number(v);
  }
  return Date.now();
}

/**
 * Recursively strips `__proto__` keys and enforces max nesting depth.
 *
 * @param {unknown} value
 * @param {number} [depth=1]
 * @param {number} [maxDepth=20]
 * @returns {unknown}
 */
export function sanitizePayload(value, depth = 1, maxDepth = MAX_PAYLOAD_DEPTH) {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (depth > maxDepth) {
    throw new AppError(
      'INVALID_PAYLOAD',
      `Payload nesting depth exceeds maximum of ${maxDepth} levels`,
      400
    );
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizePayload(item, depth + 1, maxDepth));
  }
  const clean = {};
  for (const key of Object.keys(value)) {
    if (DANGEROUS_KEYS.has(key)) continue;
    Object.defineProperty(clean, key, {
      value: sanitizePayload(value[key], depth + 1, maxDepth),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return clean;
}

// Map adapter error codes to HTTP responses
function mapAdapterError(error) {
  switch (error) {
    case 'SIGNATURE_MISSING':
    case 'SIGNATURE_FORMAT':
    case 'SIGNATURE_INVALID':
      return new AppError('SIGNATURE_INVALID', 'Invalid or missing webhook signature', 401);
    case 'TIMESTAMP_MISSING':
    case 'TIMESTAMP_INVALID':
      return new AppError('INVALID_TIMESTAMP', 'Missing or non-numeric timestamp', 400);
    case 'TIMESTAMP_STALE':
      return new AppError('TIMESTAMP_STALE', 'Timestamp is outside the allowed tolerance window', 401);
    case 'EVENT_ID_MISSING':
      return new AppError('EVENT_ID_MISSING', 'Missing delivery ID header', 400);
    case 'EVENT_ID_INVALID':
      return new AppError('EVENT_ID_INVALID', 'Delivery ID must match /^[A-Za-z0-9_-]{8,128}$/', 400);
    default:
      return new AppError('INTERNAL_ERROR', 'Adapter verification failed', 500);
  }
}

/**
 * @param {{ db: import('mongodb').Db, queue: object, config: object }} deps
 */
export function createIngestRouter({ db, queue, config }) {
  const router = Router();

  const perSourceMax = config?.INGEST_RATE_LIMIT_MAX ?? 100;
  const ipMax = config?.INGEST_IP_RATE_LIMIT_MAX ?? perSourceMax * 5;
  const windowMs = config?.INGEST_RATE_LIMIT_WINDOW_MS ?? 60000;

  // IP-only rate limiter runs BEFORE per-source limiter and BEFORE body read
  const ipLimiter = createRateLimiter({
    windowMs,
    max: ipMax,
    keyGenerator: (req) => normalizeIpKey(req.ip),
  });

  // Per-source rate limiter factory (slug:ip key)
  const limiter = createRateLimiter({
    windowMs,
    max: perSourceMax,
    keyGenerator: (req) => `${req.params.sourceSlug}:${normalizeIpKey(req.ip)}`,
  });

  const rawBody = rawBodyMiddleware(config.MAX_BODY_SIZE);

  router.post(
    '/ingest/:sourceSlug',
    ipLimiter,
    limiter,
    ...rawBody,
    async (req, res, next) => {
      const { sourceSlug } = req.params;
      const requestId = req.requestId;

      try {
        // ── 3. Find source ──────────────────────────────────────────────────
        const source = await db.collection('sources').findOne({
          slug: sourceSlug,
          active: true,
        });

        if (!source) {
          throw new AppError('SOURCE_NOT_FOUND', `Source '${sourceSlug}' not found or inactive`, 404);
        }

        // ── 4. Lookup secret candidates (current + optional active previous) ─
        const nowMs = resolveClockMs(config);
        const now = new Date(nowMs);

        const currentSecret = process.env[source.secretEnvVar];
        const rawNodeEnv =
          config && Object.prototype.hasOwnProperty.call(config, 'NODE_ENV')
            ? config.NODE_ENV
            : process.env.NODE_ENV;
        const isProduction = normalizeNodeEnv(rawNodeEnv) === 'production';
        if (!currentSecret || (isProduction && currentSecret === 'change-me')) {
          // Log only sourceSlug, never the env var name or value
          logger.error({ sourceSlug, requestId }, 'Secret env var not configured for source');
          throw new AppError('INTERNAL_ERROR', 'An unexpected error occurred', 500);
        }

        const candidates = [{ label: 'current', value: currentSecret }];
        if (
          typeof source.previousSecretEnvVar === 'string' &&
          source.previousSecretEnvVar.length > 0 &&
          source.previousSecretValidUntil
        ) {
          const validUntilMs = new Date(source.previousSecretValidUntil).getTime();
          if (Number.isFinite(validUntilMs) && validUntilMs > nowMs) {
            const previousSecret = process.env[source.previousSecretEnvVar];
            if (
              typeof previousSecret === 'string' &&
              Buffer.byteLength(previousSecret, 'utf8') >= MIN_PREVIOUS_SECRET_BYTES &&
              !(isProduction && previousSecret === 'change-me')
            ) {
              candidates.push({ label: 'previous', value: previousSecret });
            }
          }
        }

        // ── 5. Verify signature ─────────────────────────────────────────────
        const adapter = ADAPTERS[source.adapter];
        if (!adapter) {
          logger.error({ sourceSlug, adapter: source.adapter, requestId }, 'Unknown adapter');
          throw new AppError('INTERNAL_ERROR', 'An unexpected error occurred', 500);
        }

        const rawBody = req.body; // Buffer from express.raw
        if (!Buffer.isBuffer(rawBody)) {
          throw new AppError('INVALID_JSON', 'Empty or non-buffer request body', 400);
        }

        const verification = await adapter.verify(rawBody, req.headers, candidates, { now: nowMs });

        if (!verification.ok) {
          throw mapAdapterError(verification.error);
        }

        const verifiedWith = verification.matchedSecret || 'current';

        if (verifiedWith === 'previous') {
          const lastUsedMs = source.previousSecretLastUsedAt
            ? new Date(source.previousSecretLastUsedAt).getTime()
            : 0;
          if (!lastUsedMs || !Number.isFinite(lastUsedMs) || nowMs - lastUsedMs >= LAST_USED_THROTTLE_MS) {
            const throttleCutoff = new Date(nowMs - LAST_USED_THROTTLE_MS);
            try {
              await db.collection('sources').updateOne(
                {
                  _id: source._id,
                  $or: [
                    { previousSecretLastUsedAt: { $exists: false } },
                    { previousSecretLastUsedAt: null },
                    { previousSecretLastUsedAt: { $lte: throttleCutoff } },
                  ],
                },
                { $set: { previousSecretLastUsedAt: now } }
              );
            } catch {
              logger.warn({ sourceSlug, requestId }, 'Failed to record previousSecretLastUsedAt');
            }
          }
        }

        if (typeof verification.eventId !== 'string' || verification.eventId.length > MAX_IDENTIFIER_LENGTH) {
          throw new AppError(
            'EVENT_ID_INVALID',
            `Delivery ID must not exceed ${MAX_IDENTIFIER_LENGTH} characters`,
            400
          );
        }

        if (
          verification.eventType !== null &&
          verification.eventType !== undefined &&
          (typeof verification.eventType !== 'string' || verification.eventType.length > MAX_IDENTIFIER_LENGTH)
        ) {
          throw new AppError(
            'INVALID_PAYLOAD',
            `Event type must not exceed ${MAX_IDENTIFIER_LENGTH} characters`,
            400
          );
        }

        // ── 6. Parse JSON (only after verify) ──────────────────────────────
        let payload;
        try {
          payload = JSON.parse(rawBody.toString('utf8'));
        } catch {
          throw new AppError('INVALID_JSON', 'Request body is not valid JSON', 400);
        }

        if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
          throw new AppError('INVALID_JSON', 'Request body must be a JSON object', 400);
        }

        payload = sanitizePayload(payload, 1, MAX_PAYLOAD_DEPTH);

        // ── 7. eventType ────────────────────────────────────────────────────
        let eventType = verification.eventType;
        if (!eventType) {
          // generic-hmac: read from body.event
          eventType = typeof payload.event === 'string' ? payload.event : null;
        }
        if (!eventType) {
          throw new AppError('INVALID_PAYLOAD', 'Missing event type', 400);
        }
        if (eventType.length > MAX_IDENTIFIER_LENGTH) {
          throw new AppError(
            'INVALID_PAYLOAD',
            `Event type must not exceed ${MAX_IDENTIFIER_LENGTH} characters`,
            400
          );
        }

        // ── 8. Compute rawBodyHash and build header allow-list ──────────────
        const rawBodyHash = createHash('sha256').update(rawBody).digest('hex');

        // GitHub delivery IDs are not HMAC-signed, so deduplicate identical bodies across delivery IDs (covered while original event remains stored)
        if (source.adapter === 'github') {
          const existingByHash = await db.collection('events').findOne(
            {
              sourceId: source._id,
              rawBodyHash,
              eventId: { $ne: verification.eventId },
            },
            { projection: { _id: 1, eventId: 1 } }
          );
          if (existingByHash) {
            logger.warn(
              {
                sourceSlug,
                sourceId: source._id,
                eventId: verification.eventId,
                existingEventId: existingByHash.eventId,
                rawBodyHash,
                requestId,
              },
              'Duplicate GitHub payload detected under different delivery ID; skipping store and enqueue'
            );
            return res.status(200).json({
              ok: true,
              eventId: verification.eventId,
              deduplicated: true,
            });
          }
        }

        const safeHeaders = {};
        for (const [key, val] of Object.entries(req.headers)) {
          if (ALLOWED_HEADERS.has(key)) {
            safeHeaders[key] = val;
          }
        }

        // ── 8. Insert event (no expireAt field) ─────────────────────────────
        const eventDoc = {
          sourceId: source._id,
          sourceSlug,
          eventId: verification.eventId,
          eventType,
          status: 'received',
          rawBodyHash,
          payload,
          headers: safeHeaders,
          verifiedWith,
          deliveryAttempts: 0,
          receivedAt: now,
        };
        if (source.adapter === 'github') {
          eventDoc.bodyDedupKey = rawBodyHash;
        }

        let insertedId;
        let deduplicated = false;

        try {
          const result = await db.collection('events').insertOne(eventDoc);
          insertedId = result.insertedId;
        } catch (err) {
          // ── 9. E11000 duplicate key ──────────────────────────────────────
          if (err.code === 11000) {
            deduplicated = true;
            // Find the existing doc's _id for the eventId field
            const existing = await db.collection('events').findOne(
              { sourceId: source._id, eventId: verification.eventId },
              { projection: { _id: 1 } }
            );
            insertedId = existing?._id;
            if (source.adapter === 'github' && !existing) {
              logger.warn(
                {
                  sourceSlug,
                  sourceId: source._id,
                  eventId: verification.eventId,
                  rawBodyHash,
                  requestId,
                },
                'Duplicate GitHub payload detected under parallel delivery ID; skipping enqueue'
              );
            }
          } else {
            throw err;
          }
        }

        // ── 10. Enqueue (if not deduplicated) ───────────────────────────────
        if (!deduplicated) {
          try {
            await queue.enqueue(
              'process-event',
              'process-event',
              {
                eventObjectId: insertedId.toString(),
                eventId: verification.eventId,
                sourceId: source._id.toString(),
                sourceSlug,
                eventType,
                requestId,
              },
              { jobId: `${insertedId}_v0` }
            );
          } catch (enqErr) {
            // Log but still return 200; Phase 2 reconciliation will recover
            logger.error({ err: enqErr, requestId, sourceSlug }, 'Failed to enqueue job; event is stored');
          }
        }

        // ── 11. Return 200 ──────────────────────────────────────────────────
        return res.status(200).json({
          ok: true,
          eventId: verification.eventId,
          deduplicated,
        });
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}
