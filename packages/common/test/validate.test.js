import { describe, it, expect } from 'vitest';
import { Worker } from 'node:worker_threads';
import { validatePayload } from '../src/validate.js';

async function runValidateInWorkerWithTimeout(schemaDoc, payload, timeoutMs = 1000) {
  const validateModuleUrl = new URL('../src/validate.js', import.meta.url).href;
  const workerCode = `
    import { parentPort, workerData } from 'node:worker_threads';
    import { validatePayload } from ${JSON.stringify(validateModuleUrl)};
    const t0 = performance.now();
    const result = validatePayload(workerData.schemaDoc, workerData.payload);
    const elapsedMs = performance.now() - t0;
    parentPort.postMessage({ result, elapsedMs });
  `;

  const worker = new Worker(workerCode, {
    eval: true,
    workerData: { schemaDoc, payload },
  });

  let timer;
  try {
    return await Promise.race([
      new Promise((resolve, reject) => {
        worker.once('message', resolve);
        worker.once('error', reject);
      }),
      new Promise((_, reject) => {
        timer = setTimeout(async () => {
          await worker.terminate();
          reject(new Error(`Validation exceeded ${timeoutMs}ms (likely catastrophic ReDoS backtracking)`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    await worker.terminate().catch(() => {});
  }
}

describe('validatePayload', () => {
  const schemaDoc = {
    _id: 'schema_123',
    version: 1,
    schema: {
      $schema: 'http://json-schema.org/draft-07/schema#',
      type: 'object',
      required: ['event', 'amount'],
      properties: {
        event: { type: 'string' },
        amount: { type: 'number', minimum: 1 },
      },
      additionalProperties: false,
    },
  };

  it('returns valid: true and empty errors for conforming payload', () => {
    const payload = { event: 'payment.created', amount: 100 };
    const result = validatePayload(schemaDoc, payload);
    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
  });

  it('returns valid: false and standardized error list for non-conforming payload', () => {
    const payload = { event: 'payment.created', amount: 'not-a-number' };
    const result = validatePayload(schemaDoc, payload);
    expect(result.valid).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.errors[0]).toHaveProperty('path');
    expect(result.errors[0]).toHaveProperty('keyword');
  });

  it('never leaks payload values or raw schema definitions in errors', () => {
    const payload = {
      event: 'SECRET_EVENT_TYPE',
      amount: 'SECRET_PAYLOAD_VALUE_9999',
    };
    const result = validatePayload(schemaDoc, payload);
    const serialized = JSON.stringify(result.errors);
    expect(serialized).not.toContain('SECRET_PAYLOAD_VALUE');
    expect(serialized).not.toContain('SECRET_EVENT_TYPE');
  });

  it('caps validation errors to max 20 items', () => {
    const schemaWithManyFields = {
      _id: 'schema_many',
      version: 1,
      schema: {
        type: 'object',
        required: Array.from({ length: 30 }, (_, i) => `field_${i}`),
      },
    };
    const result = validatePayload(schemaWithManyFields, {});
    expect(result.valid).toBe(false);
    expect(result.errors.length).toBeLessThanOrEqual(20);
  });

  it('compiles and validates v1 and v2 schemas sharing the exact same $id without Ajv collision', () => {
    const sharedId = 'https://hookmend.dev/schemas/payment-created.json';
    const v1Doc = {
      _id: 'schema_shared_id_v1',
      version: 1,
      schema: {
        $id: sharedId,
        $schema: 'http://json-schema.org/draft-07/schema#',
        type: 'object',
        required: ['event', 'amount'],
        properties: {
          event: { type: 'string' },
          amount: { type: 'number' },
        },
        additionalProperties: false,
      },
    };
    const v2Doc = {
      _id: 'schema_shared_id_v2',
      version: 2,
      schema: {
        $id: sharedId,
        $schema: 'http://json-schema.org/draft-07/schema#',
        type: 'object',
        required: ['event', 'amount', 'currency'],
        properties: {
          event: { type: 'string' },
          amount: { type: 'number' },
          currency: { type: 'string' },
        },
        additionalProperties: false,
      },
    };

    expect(validatePayload(v1Doc, { event: 'payment.created', amount: 100 }).valid).toBe(true);
    expect(validatePayload(v2Doc, { event: 'payment.created', amount: 100, currency: 'INR' }).valid).toBe(true);
    expect(validatePayload(v2Doc, { event: 'payment.created', amount: 100 }).valid).toBe(false);
    // Caller schema objects keep original $id untouched
    expect(v1Doc.schema.$id).toBe(sharedId);
    expect(v2Doc.schema.$id).toBe(sharedId);
  });

  it('^(a+)+$ against 5000 "a" plus "!" finishes well under 1 second, for both pattern and patternProperties', async () => {
    const attack = 'a'.repeat(5000) + '!';

    const patternSchema = {
      _id: 'schema_redos_pattern',
      version: 1,
      schema: {
        type: 'object',
        properties: {
          code: { type: 'string', pattern: '^(a+)+$' },
        },
        required: ['code'],
      },
    };

    const patOut = await runValidateInWorkerWithTimeout(patternSchema, { code: attack }, 1000);
    expect(patOut.result.valid).toBe(false);
    expect(patOut.elapsedMs).toBeLessThan(1000);

    const patternPropsSchema = {
      _id: 'schema_redos_patprops',
      version: 1,
      schema: {
        type: 'object',
        patternProperties: {
          '^(a+)+$': { type: 'string' },
        },
        additionalProperties: false,
      },
    };

    const ppOut = await runValidateInWorkerWithTimeout(patternPropsSchema, { [attack]: 'value' }, 1000);
    expect(ppOut.result.valid).toBe(false);
    expect(ppOut.elapsedMs).toBeLessThan(1000);
  }, 10000);

  it('common patterns (anchored, unanchored, \\d, unicode) give the same matching behavior', () => {
    const schemaDoc = {
      _id: 'schema_common_patterns',
      version: 1,
      schema: {
        type: 'object',
        required: ['anchored', 'unanchored', 'digits', 'unicode'],
        properties: {
          anchored: { type: 'string', pattern: '^pay_[0-9]+$' },
          unanchored: { type: 'string', pattern: 'order' },
          digits: { type: 'string', pattern: '^\\d{4}-\\d{2}$' },
          unicode: { type: 'string', pattern: '^[\\p{L}\\u0041\\u{1F600}]+$' },
        },
        patternProperties: {
          '^meta_\\p{L}+$': { type: 'string' },
        },
        additionalProperties: false,
      },
    };

    expect(
      validatePayload(schemaDoc, {
        anchored: 'pay_12345',
        unanchored: 'prefix-order-suffix',
        digits: '2026-12',
        unicode: 'caféA😀',
        meta_region: 'eu',
      }).valid
    ).toBe(true);

    // Anchored rejects prefix/suffix noise
    expect(
      validatePayload(schemaDoc, {
        anchored: 'xpay_12345',
        unanchored: 'order',
        digits: '2026-12',
        unicode: 'café',
      }).valid
    ).toBe(false);

    // Unanchored requires substring match
    expect(
      validatePayload(schemaDoc, {
        anchored: 'pay_1',
        unanchored: 'invoice',
        digits: '2026-12',
        unicode: 'café',
      }).valid
    ).toBe(false);

    // \d rejects non-digits
    expect(
      validatePayload(schemaDoc, {
        anchored: 'pay_1',
        unanchored: 'order',
        digits: '2026-ab',
        unicode: 'café',
      }).valid
    ).toBe(false);

    // Unicode pattern rejects ASCII digits; patternProperties enforces meta_ value type
    expect(
      validatePayload(schemaDoc, {
        anchored: 'pay_1',
        unanchored: 'order',
        digits: '2026-12',
        unicode: 'abc123',
      }).valid
    ).toBe(false);

    expect(
      validatePayload(schemaDoc, {
        anchored: 'pay_1',
        unanchored: 'order',
        digits: '2026-12',
        unicode: 'café',
        meta_region: 999,
      }).valid
    ).toBe(false);
  });
});
