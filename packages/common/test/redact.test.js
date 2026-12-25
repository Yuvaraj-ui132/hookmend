/**
 * redact.test.js — Unit tests for schema redaction allow-list (D28)
 */

import { describe, it, expect } from 'vitest';
import { Writable } from 'node:stream';
import { redactSchema } from '../src/redact.js';
import { createLogger } from '../src/logger.js';

describe('redactSchema', () => {
  it('keeps allowed keys: type, properties, required, items, additionalProperties, anyOf, oneOf, allOf, format', () => {
    const schema = {
      type: 'object',
      properties: {
        amount: { type: 'number', default: 0, description: 'The amount', minimum: 0 },
      },
      required: ['amount'],
      additionalProperties: false,
      title: 'My Schema',
      description: 'Should be removed',
      default: {},
      examples: [{}],
    };
    const result = redactSchema(schema);
    expect(result.type).toBe('object');
    expect(result.required).toEqual(['amount']);
    expect(result.additionalProperties).toBe(false);
    expect(result.title).toBeUndefined();
    expect(result.description).toBeUndefined();
    expect(result.default).toBeUndefined();
    expect(result.examples).toBeUndefined();
  });

  it('removes enum, const, default, description, pattern from nested property', () => {
    const schema = {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          enum: ['active', 'inactive'],
          const: 'active',
          default: 'active',
          description: 'Remove me',
          pattern: '^[a-z]+$',
          title: 'Status',
        },
      },
    };
    const result = redactSchema(schema);
    const statusProp = result.properties.status;
    expect(statusProp.type).toBe('string');
    expect(statusProp.enum).toBeUndefined();
    expect(statusProp.const).toBeUndefined();
    expect(statusProp.default).toBeUndefined();
    expect(statusProp.description).toBeUndefined();
    expect(statusProp.pattern).toBeUndefined();
    expect(statusProp.title).toBeUndefined();
  });

  it('recursively redacts nested properties', () => {
    const schema = {
      type: 'object',
      properties: {
        meta: {
          type: 'object',
          description: 'Nested',
          properties: {
            ref: { type: 'string', default: 'foo', description: 'Remove' },
          },
        },
      },
    };
    const result = redactSchema(schema);
    expect(result.properties.meta.description).toBeUndefined();
    expect(result.properties.meta.properties.ref.description).toBeUndefined();
    expect(result.properties.meta.properties.ref.default).toBeUndefined();
    expect(result.properties.meta.properties.ref.type).toBe('string');
  });

  it('redacts items schemas (array type)', () => {
    const schema = {
      type: 'array',
      items: {
        type: 'string',
        description: 'Remove me',
        enum: ['a', 'b'],
      },
    };
    const result = redactSchema(schema);
    expect(result.items.type).toBe('string');
    expect(result.items.description).toBeUndefined();
    expect(result.items.enum).toBeUndefined();
  });

  it('handles anyOf, oneOf, allOf arrays', () => {
    const schema = {
      anyOf: [
        { type: 'string', description: 'Remove' },
        { type: 'number', default: 0 },
      ],
    };
    const result = redactSchema(schema);
    expect(result.anyOf[0].type).toBe('string');
    expect(result.anyOf[0].description).toBeUndefined();
    expect(result.anyOf[1].default).toBeUndefined();
  });

  it('no payload value appears in the redacted schema', () => {
    const schema = {
      type: 'object',
      properties: {
        secretField: {
          type: 'string',
          // If somehow a value snuck in via default/example, it should be removed
          default: 'actual_secret_value_12345',
          examples: ['secret_value_67890'],
        },
      },
    };
    const result = redactSchema(schema);
    const str = JSON.stringify(result);
    expect(str).not.toContain('actual_secret_value_12345');
    expect(str).not.toContain('secret_value_67890');
  });

  it('recursively redacts object-valued additionalProperties and strips nested enum and description', () => {
    const schema = {
      type: 'object',
      properties: {
        metadata: {
          type: 'object',
          additionalProperties: {
            type: 'object',
            description: 'Secret description inside additionalProperties',
            enum: ['SECRET_VAL_A', 'SECRET_VAL_B'],
            properties: {
              tag: {
                type: 'string',
                description: 'Nested secret tag description',
                enum: ['NESTED_SECRET_TAG'],
              },
            },
            additionalProperties: {
              type: 'string',
              description: 'Deeply nested secret description',
              enum: ['DEEP_SECRET_ENUM'],
            },
          },
        },
      },
    };

    const result = redactSchema(schema);
    const serialized = JSON.stringify(result);

    expect(result.properties.metadata.additionalProperties.type).toBe('object');
    expect(result.properties.metadata.additionalProperties.description).toBeUndefined();
    expect(result.properties.metadata.additionalProperties.enum).toBeUndefined();
    expect(result.properties.metadata.additionalProperties.properties.tag.type).toBe('string');
    expect(result.properties.metadata.additionalProperties.properties.tag.description).toBeUndefined();
    expect(result.properties.metadata.additionalProperties.properties.tag.enum).toBeUndefined();
    expect(result.properties.metadata.additionalProperties.additionalProperties.type).toBe('string');
    expect(result.properties.metadata.additionalProperties.additionalProperties.description).toBeUndefined();
    expect(result.properties.metadata.additionalProperties.additionalProperties.enum).toBeUndefined();
    expect(serialized).not.toContain('SECRET_VAL_A');
    expect(serialized).not.toContain('NESTED_SECRET_TAG');
    expect(serialized).not.toContain('DEEP_SECRET_ENUM');
    expect(serialized).not.toContain('Secret description');
  });

  it('preserves boolean additionalProperties values (true and false)', () => {
    const schema = {
      type: 'object',
      additionalProperties: false,
      properties: {
        strictObj: {
          type: 'object',
          additionalProperties: false,
        },
        openObj: {
          type: 'object',
          additionalProperties: true,
        },
      },
    };

    const result = redactSchema(schema);
    expect(result.additionalProperties).toBe(false);
    expect(result.properties.strictObj.additionalProperties).toBe(false);
    expect(result.properties.openObj.additionalProperties).toBe(true);
  });
});

describe('createLogger header redaction', () => {
  it('redacts x-hookmend-signature, x-gateway-signature, x-hub-signature-256, and authorization', () => {
    const chunks = [];
    const dest = new Writable({
      write(chunk, _enc, cb) {
        chunks.push(chunk.toString());
        cb();
      },
    });
    const log = createLogger({}, dest);

    log.info(
      {
        headers: {
          authorization: 'Bearer secret-token',
          'x-gateway-signature': 'sha256=abc',
          'x-hub-signature-256': 'sha256=def',
          'x-hookmend-signature': 'sha256=ghi',
          'x-hookmend-event-id': 'evt_1',
        },
      },
      'delivery log'
    );

    expect(chunks.length).toBe(1);
    const parsed = JSON.parse(chunks[0]);
    expect(parsed.headers.authorization).toBe('[REDACTED]');
    expect(parsed.headers['x-gateway-signature']).toBe('[REDACTED]');
    expect(parsed.headers['x-hub-signature-256']).toBe('[REDACTED]');
    expect(parsed.headers['x-hookmend-signature']).toBe('[REDACTED]');
    expect(parsed.headers['x-hookmend-event-id']).toBe('evt_1');
  });

  it('redacts outgoingSecret and outgoingSecretEnc at top level and nested paths', () => {
    const chunks = [];
    const dest = new Writable({
      write(chunk, _enc, cb) {
        chunks.push(chunk.toString());
        cb();
      },
    });
    const log = createLogger({}, dest);

    log.info(
      {
        outgoingSecret: 'top-secret-plain',
        outgoingSecretEnc: { v: 1, iv: 'iv', tag: 'tag', ct: 'ct' },
        source: {
          slug: 'src-1',
          outgoingSecret: 'nested-secret-plain',
          outgoingSecretEnc: { v: 1, iv: 'iv2', tag: 'tag2', ct: 'ct2' },
        },
      },
      'source log'
    );

    expect(chunks.length).toBe(1);
    const parsed = JSON.parse(chunks[0]);
    expect(parsed.outgoingSecret).toBe('[REDACTED]');
    expect(parsed.outgoingSecretEnc).toBe('[REDACTED]');
    expect(parsed.source.outgoingSecret).toBe('[REDACTED]');
    expect(parsed.source.outgoingSecretEnc).toBe('[REDACTED]');
    expect(parsed.source.slug).toBe('src-1');
  });
});
