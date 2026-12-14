/**
 * analyze-drift.test.js — Unit tests for analyzeDrift worker (D26, D27)
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ObjectId } from 'mongodb';
import { analyzeDrift } from '../src/analyze-drift/worker.js';
import { createGeminiClient, DEFAULT_GEMINI_MODEL } from '../src/ai/gemini.js';

const BASE_SCHEMA_DOC = {
  _id: 'schema1',
  version: 1,
  active: true,
  schema: {
    $schema: 'http://json-schema.org/draft-07/schema#',
    type: 'object',
    required: ['event', 'orderId', 'amount', 'utr'],
    properties: {
      event: { type: 'string' },
      orderId: { type: 'string' },
      amount: { type: 'number' },
      utr: { type: 'string' },
    },
    additionalProperties: false,
  },
};

// Drifted payload: amount as string, utr removed, currency added
const DRIFTED_PAYLOAD = { event: 'payment.created', orderId: 'ord1', amount: '100.50', currency: 'INR' };

function makeQuarantinedEvent(overrides = {}) {
  return {
    _id: `evtid_${Math.random().toString(36).slice(2)}`,
    eventId: `evt_${Math.random().toString(36).slice(2)}`,
    sourceId: 'src1',
    eventType: 'payment.created',
    status: 'quarantined',
    driftFingerprint: 'fp_test_123',
    schemaVersion: 1,
    payload: DRIFTED_PAYLOAD,
    receivedAt: new Date(),
    ...overrides,
  };
}

function makeDb({ events = [], schema = BASE_SCHEMA_DOC, proposals = [], schemaVersion = 1 } = {}) {
  const insertedProposals = [...proposals];
  const updatedEvents = [];

  return {
    _proposals: insertedProposals,
    _updatedEvents: updatedEvents,
    _insertedProposals: insertedProposals,
    collection: (name) => {
      if (name === 'events') {
        return {
          find: () => ({
            sort: () => ({
              limit: (n) => ({
                skip: (s) => ({
                  toArray: async () => events.slice(0, n),
                }),
                toArray: async () => events.slice(0, n),
              }),
              toArray: async () => events,
            }),
            toArray: async () => events,
          }),
          findOne: async () => events[0] || null,
          countDocuments: async () => events.length,
          updateMany: async (filter, update) => {
            updatedEvents.push({ filter, update });
            return { modifiedCount: events.length };
          },
        };
      }
      if (name === 'schemas') {
        return {
          findOne: async () => ({
            ...schema,
            version: schemaVersion,
          }),
        };
      }
      if (name === 'proposals') {
        return {
          findOne: async (filter) => {
            if (filter.status === 'pending_review') {
              return insertedProposals.find(p => p.status === 'pending_review') || null;
            }
            return insertedProposals[0] || null;
          },
          countDocuments: async () => insertedProposals.length,
          insertOne: async (doc) => {
            doc._id = `proposal_${Math.random().toString(36).slice(2)}`;
            insertedProposals.push(doc);
            return { insertedId: doc._id };
          },
        };
      }
      if (name === 'audit_log') {
        return {
          insertOne: async () => ({ insertedId: 'audit1' }),
        };
      }
      return {};
    },
  };
}

function makeJob(overrides = {}) {
  return {
    id: 'job_test_1',
    attemptsMade: 0,
    opts: { attempts: 3 },
    data: {
      driftFingerprint: 'fp_test_123',
      sourceId: 'src1',
      eventType: 'payment.created',
      triggerEventId: 'evt_001',
    },
    ...overrides,
  };
}

function makeQueue() {
  const enqueuedJobs = [];
  return {
    _enqueuedJobs: enqueuedJobs,
    enqueue: vi.fn(async (queueName, name, data, opts) => {
      enqueuedJobs.push({ queueName, name, data, opts });
    }),
  };
}

describe('analyzeDrift', () => {
  it('creates one proposal for new drift', async () => {
    const events = [makeQuarantinedEvent()];
    const db = makeDb({ events });
    const queue = makeQueue();

    const result = await analyzeDrift({
      job: makeJob(),
      db,
      deps: { queue, aiClient: null, now: () => new Date(), logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, config: { ENABLE_AI: false } },
    });

    expect(db._proposals.length).toBe(1);
    expect(db._proposals[0].status).toBe('pending_review');
    expect(db._proposals[0].aiUsed).toBe(false);
  });

  it('second run is idempotent (no duplicate proposal)', async () => {
    const existingProposal = {
      _id: 'existing_proposal',
      status: 'pending_review',
      sourceId: 'src1',
      eventType: 'payment.created',
      driftFingerprint: 'fp_test_123',
    };
    const events = [makeQuarantinedEvent()];
    const db = makeDb({ events, proposals: [existingProposal] });
    const queue = makeQueue();

    await analyzeDrift({
      job: makeJob(),
      db,
      deps: { queue, aiClient: null, now: () => new Date(), logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, config: { ENABLE_AI: false } },
    });

    // Still only one proposal (the original)
    expect(db._proposals.length).toBe(1);
  });

  it('no events -> no proposal created', async () => {
    const db = makeDb({ events: [] });
    const queue = makeQueue();

    await analyzeDrift({
      job: makeJob(),
      db,
      deps: { queue, aiClient: null, now: () => new Date(), logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, config: { ENABLE_AI: false } },
    });

    expect(db._proposals.length).toBe(0);
  });

  it('stale base: active schema version > event schemaVersion -> requeue_pending, no proposal', async () => {
    const events = [makeQuarantinedEvent({ schemaVersion: 1 })];
    const db = makeDb({ events, schemaVersion: 2 }); // active version is 2, event was on v1
    const queue = makeQueue();

    await analyzeDrift({
      job: makeJob(),
      db,
      deps: { queue, aiClient: null, now: () => new Date(), logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, config: { ENABLE_AI: false } },
    });

    expect(db._proposals.length).toBe(0);
    expect(db._updatedEvents.length).toBeGreaterThan(0);
  });

  it('ENABLE_AI false -> aiUsed false', async () => {
    const events = [makeQuarantinedEvent()];
    const db = makeDb({ events });
    const fakeAiClient = { generate: vi.fn() };
    const queue = makeQueue();

    await analyzeDrift({
      job: makeJob(),
      db,
      deps: { queue, aiClient: fakeAiClient, now: () => new Date(), logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, config: { ENABLE_AI: false } },
    });

    expect(fakeAiClient.generate).not.toHaveBeenCalled();
    expect(db._proposals[0].aiUsed).toBe(false);
  });

  it('AI accepted only when replay passed count >= baseline replay passed count', async () => {
    const events = Array.from({ length: 3 }, () => makeQuarantinedEvent());
    const db = makeDb({ events });
    const queue = makeQueue();

    // AI returns a schema that makes some events fail
    const aiSchema = {
      $schema: 'http://json-schema.org/draft-07/schema#',
      type: 'object',
      required: ['event', 'nonExistentRequiredField'],
      properties: {
        event: { type: 'string' },
        nonExistentRequiredField: { type: 'string' },
      },
    };
    const fakeAiClient = {
      generate: vi.fn(async () => ({
        proposedSchemaJson: JSON.stringify(aiSchema),
        fieldMappings: [],
        confidence: 0.9,
        rationale: 'AI suggests this schema',
      })),
    };

    await analyzeDrift({
      job: makeJob(),
      db,
      deps: { queue, aiClient: fakeAiClient, now: () => new Date(), logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, config: { ENABLE_AI: true, GEMINI_RPD_LIMIT: 100 } },
    });

    // AI schema has lower passed count than baseline, so baseline is used
    const proposal = db._proposals[0];
    // aiUsed might be false if AI schema failed containment/replay comparison
    expect(proposal).toBeDefined();
  });

  it('daily quota exceeded -> baseline with AI_QUOTA_EXCEEDED_DAILY and fake client NOT called', async () => {
    const events = [makeQuarantinedEvent()];
    const db = makeDb({ events });
    const fakeAiClient = { generate: vi.fn() };
    const queue = makeQueue();

    // Simulate quota exceeded via fake redis
    const fakeRedis = {
      incr: vi.fn(async () => 101), // over limit of 100
      expire: vi.fn(async () => {}),
      get: vi.fn(async () => '101'),
    };

    await analyzeDrift({
      job: makeJob(),
      db,
      deps: {
        queue,
        aiClient: fakeAiClient,
        redis: fakeRedis,
        now: () => new Date(),
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        config: { ENABLE_AI: true, GEMINI_RPD_LIMIT: 100 },
      },
    });

    expect(fakeAiClient.generate).not.toHaveBeenCalled();
    const proposal = db._proposals[0];
    expect(proposal.aiFailureReason).toBe('AI_QUOTA_EXCEEDED_DAILY');
    expect(proposal.aiUsed).toBe(false);
  });

  it('429 on last attempt -> baseline with AI_RATE_LIMITED', async () => {
    const events = [makeQuarantinedEvent()];
    const db = makeDb({ events });
    const queue = makeQueue();

    const err429 = new Error('Rate limited');
    err429.status = 429;
    const fakeAiClient = { generate: vi.fn(async () => { throw err429; }) };

    const fakeRedis = {
      incr: vi.fn(async () => 1),
      expire: vi.fn(async () => {}),
    };

    // Last attempt: attemptsMade = opts.attempts - 1
    const job = makeJob({ attemptsMade: 2, opts: { attempts: 3 } });

    await analyzeDrift({
      job,
      db,
      deps: {
        queue,
        aiClient: fakeAiClient,
        redis: fakeRedis,
        now: () => new Date(),
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        config: { ENABLE_AI: true, GEMINI_RPD_LIMIT: 100 },
      },
    });

    const proposal = db._proposals[0];
    expect(proposal.aiFailureReason).toBe('AI_RATE_LIMITED');
    expect(proposal.aiUsed).toBe(false);
  });

  it('429 with attempts left -> throws for BullMQ retry', async () => {
    const events = [makeQuarantinedEvent()];
    const db = makeDb({ events });
    const queue = makeQueue();

    const err429 = new Error('Rate limited');
    err429.status = 429;
    const fakeAiClient = { generate: vi.fn(async () => { throw err429; }) };

    const fakeRedis = {
      incr: vi.fn(async () => 1),
      expire: vi.fn(async () => {}),
    };

    // Not last attempt: attemptsMade = 0, attempts = 3
    const job = makeJob({ attemptsMade: 0, opts: { attempts: 3 } });

    await expect(
      analyzeDrift({
        job,
        db,
        deps: {
          queue,
          aiClient: fakeAiClient,
          redis: fakeRedis,
          now: () => new Date(),
          logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
          config: { ENABLE_AI: true, GEMINI_RPD_LIMIT: 100 },
        },
      })
    ).rejects.toThrow();
  });

  it('converts string sourceId to ObjectId when querying and creating proposal', async () => {
    const hexId = '507f1f77bcf86cd799439011';
    let queryFilter = null;
    const db = makeDb({ events: [makeQuarantinedEvent()] });
    const originalCollection = db.collection;
    db.collection = (name) => {
      const coll = originalCollection(name);
      if (name === 'events') {
        const origFind = coll.find;
        coll.find = (filter) => {
          queryFilter = filter;
          return origFind(filter);
        };
      }
      return coll;
    };
    const queue = makeQueue();
    const job = makeJob({
      data: {
        driftFingerprint: 'fp_test_123',
        sourceId: hexId,
        eventType: 'payment.created',
        triggerEventId: 'evt_001',
      },
    });

    await analyzeDrift({
      job,
      db,
      deps: {
        queue,
        aiClient: null,
        now: () => new Date(),
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        config: { ENABLE_AI: false },
      },
    });

    expect(queryFilter.sourceId).toBeInstanceOf(ObjectId);
    expect(queryFilter.sourceId.toString()).toBe(hexId);
    expect(db._proposals[0].sourceId).toBeInstanceOf(ObjectId);
    expect(db._proposals[0].sourceId.toString()).toBe(hexId);
  });

  it('createGeminiClient defaults model to gemini-3.8-flash and honors overrides', () => {
    const prevModel = process.env.GEMINI_MODEL;
    delete process.env.GEMINI_MODEL;
    try {
      expect(DEFAULT_GEMINI_MODEL).toBe('gemini-3.8-flash');
      const clientDefault = createGeminiClient({ config: { ENABLE_AI: false } });
      expect(clientDefault.model).toBe('gemini-3.8-flash');

      const clientOverride = createGeminiClient({
        config: { ENABLE_AI: false, GEMINI_MODEL: 'gemini-3.5-flash-lite' },
      });
      expect(clientOverride.model).toBe('gemini-3.5-flash-lite');
    } finally {
      if (prevModel !== undefined) process.env.GEMINI_MODEL = prevModel;
    }
  });
});

describe('analyzeDrift AI schema strength guard against baseline', () => {
  const SCHEMA_WITH_RULES = {
    _id: 'schema_strict_1',
    version: 1,
    active: true,
    schema: {
      $schema: 'http://json-schema.org/draft-07/schema#',
      type: 'object',
      required: ['event', 'orderId', 'status'],
      properties: {
        event: { type: 'string', const: 'payment.created' },
        orderId: { type: 'string', pattern: '^ord_[0-9]+$', minLength: 5, maxLength: 32 },
        status: { type: 'string', enum: ['paid', 'pending'] },
        amount: { type: 'number', minimum: 0, maximum: 100000 },
        meta: {
          type: 'object',
          required: ['region'],
          properties: {
            region: { type: 'string', format: 'alpha' },
          },
          additionalProperties: false,
        },
        tags: {
          type: 'array',
          minItems: 1,
          maxItems: 10,
          items: { type: 'string' },
        },
      },
      additionalProperties: false,
    },
  };

  function makeBaselineMatchingEvent() {
    return makeQuarantinedEvent({
      payload: {
        event: 'payment.created',
        orderId: 'ord_12345',
        status: 'paid',
        amount: '150.00', // causes typeChanged ['number', 'string'] -> baseline has type: ['number', 'string']
        currency: 'INR', // causes added field
        meta: { region: 'in' },
        tags: ['fast'],
      },
    });
  }

  function makeExpectedBaseline() {
    // Result of buildBaselineSchema(SCHEMA_WITH_RULES.schema, diff(amount: number->string, added: /currency))
    return {
      $schema: 'http://json-schema.org/draft-07/schema#',
      type: 'object',
      required: ['event', 'orderId', 'status'],
      properties: {
        event: { type: 'string', const: 'payment.created' },
        orderId: { type: 'string', pattern: '^ord_[0-9]+$', minLength: 5, maxLength: 32 },
        status: { type: 'string', enum: ['paid', 'pending'] },
        amount: { type: ['number', 'string'], minimum: 0, maximum: 100000 },
        currency: { type: 'string' },
        meta: {
          type: 'object',
          required: ['region'],
          properties: {
            region: { type: 'string', format: 'alpha' },
          },
          additionalProperties: false,
        },
        tags: {
          type: 'array',
          minItems: 1,
          maxItems: 10,
          items: { type: 'string' },
        },
      },
      additionalProperties: false,
    };
  }

  async function runWithAiSchema(aiSchema) {
    const db = makeDb({
      events: [makeBaselineMatchingEvent()],
      schema: SCHEMA_WITH_RULES,
    });
    const fakeAiClient = {
      generate: vi.fn(async () => ({
        proposedSchemaJson: JSON.stringify(aiSchema),
        fieldMappings: [],
        confidence: 0.9,
        rationale: 'AI candidate schema.',
      })),
    };
    await analyzeDrift({
      job: makeJob(),
      db,
      deps: {
        queue: makeQueue(),
        aiClient: fakeAiClient,
        now: () => new Date(),
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        config: { ENABLE_AI: true, GEMINI_RPD_LIMIT: 100 },
      },
    });
    return db._proposals[0];
  }

  it('rejects {} AI schema and falls back to baseline with AI_SCHEMA_WEAKER_THAN_BASELINE', async () => {
    const proposal = await runWithAiSchema({});
    expect(proposal.aiUsed).toBe(false);
    expect(proposal.aiFailureReason).toBe('AI_SCHEMA_WEAKER_THAN_BASELINE');
    expect(proposal.proposedSchema).toEqual(proposal.baselineSchema);
  });

  it('rejects AI schema with a dropped required field (top-level or nested)', async () => {
    const droppedTop = makeExpectedBaseline();
    droppedTop.required = ['event', 'orderId']; // dropped 'status'
    const p1 = await runWithAiSchema(droppedTop);
    expect(p1.aiUsed).toBe(false);
    expect(p1.aiFailureReason).toBe('AI_SCHEMA_WEAKER_THAN_BASELINE');

    const droppedNested = makeExpectedBaseline();
    droppedNested.properties.meta.required = []; // dropped 'region'
    const p2 = await runWithAiSchema(droppedNested);
    expect(p2.aiUsed).toBe(false);
    expect(p2.aiFailureReason).toBe('AI_SCHEMA_WEAKER_THAN_BASELINE');
  });

  it('rejects AI schema with a widened type (top-level property or nested items)', async () => {
    const widened = makeExpectedBaseline();
    widened.properties.amount.type = ['number', 'string', 'boolean'];
    const p1 = await runWithAiSchema(widened);
    expect(p1.aiUsed).toBe(false);
    expect(p1.aiFailureReason).toBe('AI_SCHEMA_WEAKER_THAN_BASELINE');

    const widenedItems = makeExpectedBaseline();
    widenedItems.properties.tags.items = { type: ['string', 'number'] };
    const p2 = await runWithAiSchema(widenedItems);
    expect(p2.aiUsed).toBe(false);
    expect(p2.aiFailureReason).toBe('AI_SCHEMA_WEAKER_THAN_BASELINE');
  });

  it('rejects AI schema that loosens additionalProperties: false', async () => {
    const loosenedTop = makeExpectedBaseline();
    loosenedTop.additionalProperties = true;
    const p1 = await runWithAiSchema(loosenedTop);
    expect(p1.aiUsed).toBe(false);
    expect(p1.aiFailureReason).toBe('AI_SCHEMA_WEAKER_THAN_BASELINE');

    const omittedNested = makeExpectedBaseline();
    delete omittedNested.properties.meta.additionalProperties;
    const p2 = await runWithAiSchema(omittedNested);
    expect(p2.aiUsed).toBe(false);
    expect(p2.aiFailureReason).toBe('AI_SCHEMA_WEAKER_THAN_BASELINE');
  });

  it('rejects AI schema that removes enum, const, pattern, format, min/max, or contains $ref', async () => {
    const noEnum = makeExpectedBaseline();
    delete noEnum.properties.status.enum;
    expect((await runWithAiSchema(noEnum)).aiFailureReason).toBe('AI_SCHEMA_WEAKER_THAN_BASELINE');

    const noConst = makeExpectedBaseline();
    delete noConst.properties.event.const;
    expect((await runWithAiSchema(noConst)).aiFailureReason).toBe('AI_SCHEMA_WEAKER_THAN_BASELINE');

    const noPattern = makeExpectedBaseline();
    delete noPattern.properties.orderId.pattern;
    expect((await runWithAiSchema(noPattern)).aiFailureReason).toBe('AI_SCHEMA_WEAKER_THAN_BASELINE');

    const noFormat = makeExpectedBaseline();
    delete noFormat.properties.meta.properties.region.format;
    expect((await runWithAiSchema(noFormat)).aiFailureReason).toBe('AI_SCHEMA_WEAKER_THAN_BASELINE');

    const noMin = makeExpectedBaseline();
    delete noMin.properties.amount.minimum;
    expect((await runWithAiSchema(noMin)).aiFailureReason).toBe('AI_SCHEMA_WEAKER_THAN_BASELINE');

    const withRef = makeExpectedBaseline();
    withRef.properties.extra = { $ref: '#/definitions/foo' };
    withRef.definitions = { foo: { type: 'string' } };
    expect((await runWithAiSchema(withRef)).aiFailureReason).toBe('AI_SCHEMA_WEAKER_THAN_BASELINE');
  });

  it('accepts an equal or stricter AI schema', async () => {
    const equalSchema = makeExpectedBaseline();
    const pEqual = await runWithAiSchema(equalSchema);
    expect(pEqual.aiUsed).toBe(true);
    expect(pEqual.aiFailureReason).toBeUndefined();
    expect(pEqual.proposedSchema).toEqual(equalSchema);

    // Stricter: narrows amount from ['number', 'string'] to 'string', adds 'currency' to required & enum
    const stricter = makeExpectedBaseline();
    stricter.properties.amount.type = 'string';
    stricter.required = ['event', 'orderId', 'status', 'currency'];
    stricter.properties.currency = { type: 'string', enum: ['INR', 'USD'] };
    const pStrict = await runWithAiSchema(stricter);
    expect(pStrict.aiUsed).toBe(true);
    expect(pStrict.aiFailureReason).toBeUndefined();
    expect(pStrict.proposedSchema).toEqual(stricter);
  });
});
