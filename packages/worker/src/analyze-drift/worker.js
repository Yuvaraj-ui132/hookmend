/**
 * analyze-drift/worker.js — Plain function drift analyzer (D26, D27).
 */

import { ObjectId } from 'mongodb';
import {
  writeAuditLog,
  computeStructuralDiff,
  buildBaselineSchema,
  buildBreakingChanges,
  replayEvents,
  redactSchema,
  validateAiOutput,
} from '@hookmend/common';

const UNCHANGED_RULE_KEYS = [
  'pattern',
  'format',
  'minimum',
  'exclusiveMinimum',
  'maximum',
  'exclusiveMaximum',
  'minLength',
  'maxLength',
  'minItems',
  'maxItems',
  'minProperties',
  'maxProperties',
  'uniqueItems',
  'multipleOf',
  'anyOf',
  'oneOf',
  'allOf',
  'not',
  'if',
  'then',
  'else',
  'contains',
  'propertyNames',
  'patternProperties',
  'dependencies',
];

function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function deepEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((v, i) => deepEqual(v, b[i]));
  }
  if (typeof a === 'object') {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    return keysA.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k]));
  }
  return false;
}

function hasDollarRef(node) {
  if (Array.isArray(node)) {
    return node.some(hasDollarRef);
  }
  if (!isPlainObject(node)) {
    return false;
  }
  if (Object.prototype.hasOwnProperty.call(node, '$ref')) {
    return true;
  }
  return Object.values(node).some(hasDollarRef);
}

function normalizeTypeSet(typeVal) {
  if (typeVal === undefined) return null;
  if (typeof typeVal === 'string') return new Set([typeVal]);
  if (Array.isArray(typeVal)) return new Set(typeVal);
  return null;
}

function isTypeNarrowerOrEqual(baseType, candType) {
  const baseSet = normalizeTypeSet(baseType);
  if (!baseSet) return true;
  const candSet = normalizeTypeSet(candType);
  if (!candSet || candSet.size === 0) return false;

  for (const t of candSet) {
    if (baseSet.has(t)) continue;
    if (t === 'integer' && baseSet.has('number')) continue;
    return false;
  }
  return true;
}

function checkNodeNotWeaker(base, cand) {
  if (!isPlainObject(cand)) return false;

  if (!isTypeNarrowerOrEqual(base.type, cand.type)) {
    return false;
  }

  if (Array.isArray(base.required) && base.required.length > 0) {
    if (!Array.isArray(cand.required)) return false;
    const candReq = new Set(cand.required);
    for (const reqKey of base.required) {
      if (!candReq.has(reqKey)) return false;
    }
  }

  if (base.additionalProperties === false) {
    if (cand.additionalProperties !== false) return false;
  } else if (isPlainObject(base.additionalProperties)) {
    if (cand.additionalProperties !== false) {
      if (!isPlainObject(cand.additionalProperties)) return false;
      if (!checkNodeNotWeaker(base.additionalProperties, cand.additionalProperties)) return false;
    }
  }

  if (base.enum !== undefined && !deepEqual(base.enum, cand.enum)) {
    return false;
  }

  if (
    Object.prototype.hasOwnProperty.call(base, 'const') &&
    (!Object.prototype.hasOwnProperty.call(cand, 'const') || !deepEqual(base.const, cand.const))
  ) {
    return false;
  }

  for (const key of UNCHANGED_RULE_KEYS) {
    if (
      Object.prototype.hasOwnProperty.call(base, key) &&
      base[key] !== undefined &&
      (!Object.prototype.hasOwnProperty.call(cand, key) || !deepEqual(base[key], cand[key]))
    ) {
      return false;
    }
  }

  if (isPlainObject(base.properties)) {
    if (!isPlainObject(cand.properties)) return false;
    for (const [propKey, baseProp] of Object.entries(base.properties)) {
      if (!isPlainObject(baseProp)) continue;
      if (!checkNodeNotWeaker(baseProp, cand.properties[propKey])) {
        return false;
      }
    }
  }

  if (Array.isArray(base.items)) {
    if (!Array.isArray(cand.items) || cand.items.length < base.items.length) return false;
    for (let i = 0; i < base.items.length; i++) {
      if (isPlainObject(base.items[i]) && !checkNodeNotWeaker(base.items[i], cand.items[i])) {
        return false;
      }
    }
    if (base.additionalItems === false && cand.additionalItems !== false) {
      return false;
    }
  } else if (isPlainObject(base.items)) {
    if (!isPlainObject(cand.items)) return false;
    if (!checkNodeNotWeaker(base.items, cand.items)) {
      return false;
    }
  }

  return true;
}

/**
 * Verifies an AI-proposed schema is at least as strict as the baseline schema.
 * Rejects `$ref` anywhere in the candidate schema and enforces non-weakening
 * invariants recursively across `properties` and `items`.
 *
 * @param {object | null | undefined} baseline
 * @param {object} candidate
 * @returns {boolean}
 */
export function isAiSchemaAtLeastAsStrict(baseline, candidate) {
  if (!isPlainObject(candidate) || hasDollarRef(candidate)) {
    return false;
  }
  if (!isPlainObject(baseline)) {
    return true;
  }
  return checkNodeNotWeaker(baseline, candidate);
}

/**
 * Analyzes schema drift for quarantined events, generates proposal, and performs replay.
 *
 * @param {{
 *   job: object,
 *   db: object,
 *   deps: {
 *     queue?: object,
 *     aiClient?: object,
 *     redis?: object,
 *     now?: () => Date,
 *     logger?: object,
 *     config?: object
 *   }
 * }} params
 * @returns {Promise<object>}
 */
export async function analyzeDrift({ job, db, deps }) {
  const {
    queue,
    aiClient,
    redis,
    now: nowFn = () => new Date(),
    logger = console,
    config = {},
  } = deps;

  const { driftFingerprint, sourceId: rawSourceId, eventType } = job.data;
  const sourceId =
    typeof rawSourceId === 'string' && ObjectId.isValid(rawSourceId)
      ? new ObjectId(rawSourceId)
      : rawSourceId;
  const now = nowFn();

  // 1. Fetch quarantined events matching this drift fingerprint
  const eventsColl = db.collection('events');
  const events = await eventsColl
    .find({
      sourceId,
      eventType,
      driftFingerprint,
      status: 'quarantined',
    })
    .sort({ receivedAt: 1 })
    .limit(100)
    .toArray();

  if (!events || events.length === 0) {
    logger.info?.({ driftFingerprint }, 'No quarantined events found for drift analysis');
    return { status: 'no_events' };
  }

  // 2. Idempotency: Check if a proposal is already pending review
  const proposalsColl = db.collection('proposals');
  const existingProposal = await proposalsColl.findOne({
    sourceId,
    eventType,
    driftFingerprint,
    status: 'pending_review',
  });

  if (existingProposal) {
    logger.info?.({ driftFingerprint, proposalId: existingProposal._id }, 'Proposal already pending review; skipping');
    return { status: 'proposal_already_exists', proposalId: existingProposal._id };
  }

  // 3. Stale base check: Check active schema version
  const activeSchema = await db.collection('schemas').findOne({
    sourceId,
    eventType,
    active: true,
  });

  const eventSchemaVersion = events[0]?.schemaVersion;
  if (activeSchema && eventSchemaVersion !== undefined && activeSchema.version > eventSchemaVersion) {
    // Active schema has progressed since quarantine -> mark requeue_pending
    logger.info?.(
      { activeVersion: activeSchema.version, eventVersion: eventSchemaVersion },
      'Active schema is newer than quarantined event schemaVersion; marking requeue_pending'
    );

    await eventsColl.updateMany(
      { sourceId, eventType, driftFingerprint, status: 'quarantined' },
      {
        $set: { status: 'requeue_pending', statusChangedAt: now, updatedAt: now },
        $inc: { requeueSeq: 1 },
      }
    );

    await writeAuditLog(db, {
      actor: 'worker:analyze-drift',
      action: 'events.requeue_pending',
      entityType: 'events',
      entityId: driftFingerprint,
      detail: {
        reason: 'stale_base_schema',
        activeVersion: activeSchema.version,
        eventVersion: eventSchemaVersion,
      },
      timestamp: now,
    });

    return { status: 'stale_base_requeued' };
  }

  // 4. Compute structural diff across sample quarantined events
  const samplePayloads = events.map((e) => e.payload);
  const mergedAdded = new Set();
  const mergedRemoved = new Set();
  const typeChangedMap = new Map();

  for (const evt of events) {
    const diff = computeStructuralDiff(activeSchema?.schema, evt.payload);
    diff.added?.forEach((p) => mergedAdded.add(p));
    diff.removed?.forEach((p) => mergedRemoved.add(p));
    diff.typeChanged?.forEach((tc) => {
      typeChangedMap.set(tc.path, tc);
    });
  }

  const mergedDiff = {
    added: Array.from(mergedAdded),
    removed: Array.from(mergedRemoved),
    typeChanged: Array.from(typeChangedMap.values()),
  };

  const { schema: baselineSchema } = buildBaselineSchema(activeSchema?.schema, mergedDiff);
  const breakingChanges = buildBreakingChanges(activeSchema?.schema, mergedDiff);

  // 5. Replay baseline schema against quarantined events
  const baselineReplay = await replayEvents({
    db,
    sourceId,
    eventType,
    driftFingerprint,
    schema: baselineSchema || activeSchema?.schema,
    max: config.REPLAY_MAX_EVENTS || 1000,
  });

  // 6. Optional AI refinement
  let proposedSchema = baselineSchema || activeSchema?.schema;
  let replayResult = baselineReplay;
  let aiUsed = false;
  let aiFailureReason = null;
  let rationale = null;
  let fieldMappings = null;
  let confidence = undefined;

  const enableAi = Boolean(config.ENABLE_AI);

  if (enableAi && aiClient) {
    let quotaExceeded = false;

    if (redis) {
      try {
        const today = now.toISOString().slice(0, 10);
        const quotaKey = `gemini:rpd:${today}`;
        const currentCount = await redis.incr(quotaKey);
        if (currentCount === 1) {
          await redis.expire(quotaKey, 86400);
        }

        const rpdLimit = config.GEMINI_RPD_LIMIT || 100;
        if (currentCount > rpdLimit) {
          quotaExceeded = true;
          aiFailureReason = 'AI_QUOTA_EXCEEDED_DAILY';
          aiUsed = false;
        }
      } catch (redisErr) {
        logger.warn?.({ redisErr }, 'Failed checking AI Redis quota');
      }
    }

    if (!quotaExceeded) {
      const maxAttempts = job.opts?.attempts || config.ANALYZE_DRIFT_ATTEMPTS || 3;
      const isLastAttempt = (job.attemptsMade ?? 0) >= (maxAttempts - 1);

      try {
        const redactedSchema = redactSchema(activeSchema?.schema);

        const aiOutput = await aiClient.generate({
          system: 'Generate an updated JSON Schema draft-07 resolving the observed schema drift.',
          user: {
            baseSchema: redactedSchema,
            diff: mergedDiff,
            breakingChanges,
          },
        });

        const containment = validateAiOutput(aiOutput, samplePayloads, config.MAX_SCHEMA_BYTES || 102400);
        if (!containment.ok) {
          aiFailureReason = containment.reason || 'CONTAINMENT_FAILED';
          aiUsed = false;
        } else {
          const aiSchema = JSON.parse(aiOutput.proposedSchemaJson);
          if (!isAiSchemaAtLeastAsStrict(baselineSchema || activeSchema?.schema, aiSchema)) {
            aiUsed = false;
            aiFailureReason = 'AI_SCHEMA_WEAKER_THAN_BASELINE';
          } else {
            const aiReplay = await replayEvents({
              db,
              sourceId,
              eventType,
              driftFingerprint,
              schema: aiSchema,
              max: config.REPLAY_MAX_EVENTS || 1000,
            });

            if (aiReplay.passed >= baselineReplay.passed) {
              aiUsed = true;
              proposedSchema = aiSchema;
              replayResult = aiReplay;
              rationale = aiOutput.rationale;
              fieldMappings = aiOutput.fieldMappings;
              confidence = aiOutput.confidence;
            } else {
              aiUsed = false;
              aiFailureReason = 'AI_REPLAY_WORSE_THAN_BASELINE';
            }
          }
        }
      } catch (err) {
        if (err.status === 429 || err.message?.includes('429') || err.message?.includes('Rate limited')) {
          if (!isLastAttempt) {
            throw err;
          }
          aiFailureReason = 'AI_RATE_LIMITED';
          aiUsed = false;
        } else {
          aiFailureReason = err.message || 'AI_ERROR';
          aiUsed = false;
        }
      }
    }
  }

  // 7. Insert proposal into proposals collection
  const proposalDoc = {
    sourceId,
    eventType,
    driftFingerprint,
    baseSchemaId: activeSchema?._id,
    baseSchemaVersion: activeSchema?.version,
    proposedSchema,
    baselineSchema,
    breakingChanges,
    status: 'pending_review',
    aiUsed,
    ...(aiFailureReason ? { aiFailureReason } : {}),
    ...(rationale ? { rationale } : {}),
    ...(fieldMappings ? { fieldMappings } : {}),
    ...(confidence !== undefined ? { confidence } : {}),
    replay: replayResult,
    sampleEventCount: events.length,
    triggerEventId: job.data.triggerEventId,
    createdAt: now,
    updatedAt: now,
  };

  const insertRes = await proposalsColl.insertOne(proposalDoc);
  const proposalId = insertRes.insertedId || proposalDoc._id;

  // 8. Link proposalId to all quarantined events for this drift
  await eventsColl.updateMany(
    { sourceId, eventType, driftFingerprint, status: 'quarantined' },
    { $set: { proposalId, updatedAt: now } }
  );

  // 9. Write audit log
  await writeAuditLog(db, {
    actor: 'worker:analyze-drift',
    action: 'proposal.created',
    entityType: 'proposal',
    entityId: proposalId,
    detail: {
      sourceId,
      eventType,
      driftFingerprint,
      aiUsed,
      passedCount: replayResult.passed,
      failedCount: replayResult.failed,
    },
    timestamp: now,
  });

  return { status: 'proposal_created', proposalId };
}
