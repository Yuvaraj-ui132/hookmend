import { describe, it, expect, beforeEach, vi } from 'vitest';
import crypto from 'node:crypto';
import { verify as verifyGithub } from '../../src/adapters/github.js';
import { verify as verifyGenericHmac } from '../../src/adapters/generic-hmac.js';

const SECRET = 'test-secret-key-for-unit-tests';

function sign(secret, data) {
  return 'sha256=' + crypto.createHmac('sha256', secret).update(data).digest('hex');
}

function signGenericHmac(secret, timestamp, deliveryId, rawBodyStr) {
  return 'sha256=' + crypto.createHmac('sha256', secret).update(`${timestamp}.${deliveryId}.${rawBodyStr}`).digest('hex');
}

// ─── GitHub Adapter ───────────────────────────────────────────────────────────

describe('github adapter', () => {
  const body = Buffer.from(JSON.stringify({ ref: 'refs/heads/main' }));
  const deliveryId = 'github-delivery-001';
  const eventType = 'push';

  function validHeaders(overrides = {}) {
    return {
      'x-hub-signature-256': sign(SECRET, body),
      'x-github-delivery': deliveryId,
      'x-github-event': eventType,
      'content-type': 'application/json',
      ...overrides,
    };
  }

  it('returns ok for valid signature', async () => {
    const result = await verifyGithub(body, validHeaders(), SECRET);
    expect(result.ok).toBe(true);
    expect(result.eventId).toBe(deliveryId);
    expect(result.eventType).toBe(eventType);
    expect(typeof result.timestamp).toBe('number');
    expect(result.error).toBeNull();
  });

  it('returns SIGNATURE_INVALID for wrong secret', async () => {
    const result = await verifyGithub(body, validHeaders(), 'wrong-secret');
    expect(result.ok).toBe(false);
    expect(result.error).toBe('SIGNATURE_INVALID');
  });

  it('returns SIGNATURE_FORMAT for non-hex signature', async () => {
    const result = await verifyGithub(body, validHeaders({ 'x-hub-signature-256': 'sha256=GGGGGG' + 'a'.repeat(58) }), SECRET);
    expect(result.ok).toBe(false);
    expect(result.error).toBe('SIGNATURE_FORMAT');
  });

  it('returns SIGNATURE_FORMAT for wrong length hex', async () => {
    const result = await verifyGithub(body, validHeaders({ 'x-hub-signature-256': 'sha256=' + 'a'.repeat(32) }), SECRET);
    expect(result.ok).toBe(false);
    expect(result.error).toBe('SIGNATURE_FORMAT');
  });

  it('returns SIGNATURE_MISSING when x-hub-signature-256 absent', async () => {
    const h = validHeaders();
    delete h['x-hub-signature-256'];
    const result = await verifyGithub(body, h, SECRET);
    expect(result.ok).toBe(false);
    expect(result.error).toBe('SIGNATURE_MISSING');
  });

  it('returns EVENT_ID_MISSING when x-github-delivery absent', async () => {
    const h = validHeaders();
    delete h['x-github-delivery'];
    const result = await verifyGithub(body, h, SECRET);
    expect(result.ok).toBe(false);
    expect(result.error).toBe('EVENT_ID_MISSING');
  });

  describe('secret rotation candidates', () => {
    const CURRENT = 'github-current-secret-at-least-32-bytes!!';
    const PREVIOUS = 'github-previous-secret-at-least-32-bytes!';
    const candidates = [
      { label: 'current', value: CURRENT },
      { label: 'previous', value: PREVIOUS },
    ];

    it('accepts signature from current candidate and returns matchedSecret=current', async () => {
      const h = validHeaders({ 'x-hub-signature-256': sign(CURRENT, body) });
      const result = await verifyGithub(body, h, candidates);
      expect(result.ok).toBe(true);
      expect(result.matchedSecret).toBe('current');
    });

    it('accepts signature from previous candidate during rotation and returns matchedSecret=previous', async () => {
      const h = validHeaders({ 'x-hub-signature-256': sign(PREVIOUS, body) });
      const result = await verifyGithub(body, h, candidates);
      expect(result.ok).toBe(true);
      expect(result.matchedSecret).toBe('previous');
    });

    it('rejects previous secret when no rotation list is passed', async () => {
      const h = validHeaders({ 'x-hub-signature-256': sign(PREVIOUS, body) });
      const result = await verifyGithub(body, h, CURRENT);
      expect(result.ok).toBe(false);
      expect(result.error).toBe('SIGNATURE_INVALID');
    });

    it('rejects wrong secret with candidate list and tampered body', async () => {
      const hWrong = validHeaders({ 'x-hub-signature-256': sign('wrong-secret-value-at-least-32-bytes-000', body) });
      const wrongRes = await verifyGithub(body, hWrong, candidates);
      expect(wrongRes.ok).toBe(false);
      expect(wrongRes.error).toBe('SIGNATURE_INVALID');

      const hValid = validHeaders({ 'x-hub-signature-256': sign(PREVIOUS, body) });
      const tamperedRes = await verifyGithub(Buffer.from(JSON.stringify({ ref: 'refs/heads/evil' })), hValid, candidates);
      expect(tamperedRes.ok).toBe(false);
      expect(tamperedRes.error).toBe('SIGNATURE_INVALID');
    });

    it('computes HMAC and timingSafeEqual for EVERY candidate without early exit', async () => {
      const hmacSpy = vi.spyOn(crypto, 'createHmac');
      const eqSpy = vi.spyOn(crypto, 'timingSafeEqual');
      try {
        const h = validHeaders({ 'x-hub-signature-256': sign(CURRENT, body) });
        const result = await verifyGithub(body, h, candidates);
        expect(result.ok).toBe(true);
        expect(result.matchedSecret).toBe('current');
        // subtract 1 from the sign() helper call above
        const hmacCalls = hmacSpy.mock.calls.length - 1;
        expect(hmacCalls).toBe(2);
        expect(eqSpy.mock.calls.length).toBe(2);
      } finally {
        hmacSpy.mockRestore();
        eqSpy.mockRestore();
      }
    });
  });
});

// ─── Generic HMAC Adapter ─────────────────────────────────────────────────────

describe('generic-hmac adapter', () => {
  const bodyObj = { event: 'payment.created', orderId: 'ord-001' };
  const body = Buffer.from(JSON.stringify(bodyObj));
  const deliveryId = 'delivery-001';

  function makeTimestamp(offsetMs = 0) {
    return String(Date.now() + offsetMs);
  }

  function validHeaders(ts, overrides = {}) {
    const id = overrides['x-gateway-delivery-id'] ?? deliveryId;
    return {
      'x-gateway-signature': signGenericHmac(SECRET, ts, id, body.toString()),
      'x-gateway-timestamp': ts,
      'x-gateway-delivery-id': id,
      'content-type': 'application/json',
      ...overrides,
    };
  }

  it('returns ok for valid signature', async () => {
    const ts = makeTimestamp();
    const result = await verifyGenericHmac(body, validHeaders(ts), SECRET);
    expect(result.ok).toBe(true);
    expect(result.eventId).toBe(deliveryId);
    expect(result.eventType).toBeNull();
    expect(result.error).toBeNull();
  });

  it('returns SIGNATURE_INVALID for wrong secret', async () => {
    const ts = makeTimestamp();
    const result = await verifyGenericHmac(body, validHeaders(ts), 'wrong-secret');
    expect(result.ok).toBe(false);
    expect(result.error).toBe('SIGNATURE_INVALID');
  });

  it('returns SIGNATURE_FORMAT for non-hex signature', async () => {
    const ts = makeTimestamp();
    const h = validHeaders(ts, { 'x-gateway-signature': 'sha256=GGGGGG' + 'a'.repeat(58) });
    const result = await verifyGenericHmac(body, h, SECRET);
    expect(result.ok).toBe(false);
    expect(result.error).toBe('SIGNATURE_FORMAT');
  });

  it('returns SIGNATURE_FORMAT for wrong length hex', async () => {
    const ts = makeTimestamp();
    const h = validHeaders(ts, { 'x-gateway-signature': 'sha256=' + 'a'.repeat(32) });
    const result = await verifyGenericHmac(body, h, SECRET);
    expect(result.ok).toBe(false);
    expect(result.error).toBe('SIGNATURE_FORMAT');
  });

  it('returns SIGNATURE_MISSING when x-gateway-signature absent', async () => {
    const ts = makeTimestamp();
    const h = validHeaders(ts);
    delete h['x-gateway-signature'];
    const result = await verifyGenericHmac(body, h, SECRET);
    expect(result.ok).toBe(false);
    expect(result.error).toBe('SIGNATURE_MISSING');
  });

  it('returns TIMESTAMP_MISSING when x-gateway-timestamp absent', async () => {
    const ts = makeTimestamp();
    const h = validHeaders(ts);
    delete h['x-gateway-timestamp'];
    const result = await verifyGenericHmac(body, h, SECRET);
    expect(result.ok).toBe(false);
    expect(result.error).toBe('TIMESTAMP_MISSING');
  });

  it('returns TIMESTAMP_INVALID for non-integer timestamp', async () => {
    const ts = 'not-a-number';
    const h = validHeaders(ts);
    const result = await verifyGenericHmac(body, h, SECRET);
    expect(result.ok).toBe(false);
    expect(result.error).toBe('TIMESTAMP_INVALID');
  });

  it('returns EVENT_ID_MISSING when x-gateway-delivery-id absent', async () => {
    const ts = makeTimestamp();
    const h = validHeaders(ts);
    delete h['x-gateway-delivery-id'];
    const result = await verifyGenericHmac(body, h, SECRET);
    expect(result.ok).toBe(false);
    expect(result.error).toBe('EVENT_ID_MISSING');
  });

  it('returns TIMESTAMP_STALE for too-old timestamp', async () => {
    const ts = makeTimestamp(-400_000); // 400 seconds ago
    const h = validHeaders(ts);
    const result = await verifyGenericHmac(body, h, SECRET);
    expect(result.ok).toBe(false);
    expect(result.error).toBe('TIMESTAMP_STALE');
  });

  it('returns TIMESTAMP_STALE for far-future timestamp', async () => {
    const ts = makeTimestamp(400_000); // 400 seconds in future
    const h = validHeaders(ts);
    const result = await verifyGenericHmac(body, h, SECRET);
    expect(result.ok).toBe(false);
    expect(result.error).toBe('TIMESTAMP_STALE');
  });

  it('returns SIGNATURE_INVALID when signature computed over body only (no timestamp)', async () => {
    const ts = makeTimestamp();
    // Sign without timestamp prefix — this must fail
    const badSig = 'sha256=' + crypto.createHmac('sha256', SECRET).update(body).digest('hex');
    const h = validHeaders(ts, { 'x-gateway-signature': badSig });
    const result = await verifyGenericHmac(body, h, SECRET);
    expect(result.ok).toBe(false);
    expect(result.error).toBe('SIGNATURE_INVALID');
  });

  it('returns SIGNATURE_INVALID when valid signature is replayed with a substituted deliveryId', async () => {
    const ts = makeTimestamp();
    const originalSig = signGenericHmac(SECRET, ts, deliveryId, body.toString());
    const result = await verifyGenericHmac(
      body,
      {
        'x-gateway-signature': originalSig,
        'x-gateway-timestamp': ts,
        'x-gateway-delivery-id': 'attacker-substituted-delivery-id',
        'content-type': 'application/json',
      },
      SECRET
    );
    expect(result.ok).toBe(false);
    expect(result.error).toBe('SIGNATURE_INVALID');
  });

  it('returns SIGNATURE_INVALID when signature computed over legacy timestamp.body string', async () => {
    const ts = makeTimestamp();
    const legacySig =
      'sha256=' + crypto.createHmac('sha256', SECRET).update(`${ts}.${body.toString()}`).digest('hex');
    const h = validHeaders(ts, { 'x-gateway-signature': legacySig });
    const result = await verifyGenericHmac(body, h, SECRET);
    expect(result.ok).toBe(false);
    expect(result.error).toBe('SIGNATURE_INVALID');
  });

  it('returns SIGNATURE_INVALID when valid signature is replayed with a changed timestamp', async () => {
    const ts = makeTimestamp();
    const originalSig = signGenericHmac(SECRET, ts, deliveryId, body.toString());
    const result = await verifyGenericHmac(
      body,
      {
        'x-gateway-signature': originalSig,
        'x-gateway-timestamp': String(Number(ts) + 1),
        'x-gateway-delivery-id': deliveryId,
        'content-type': 'application/json',
      },
      SECRET
    );
    expect(result.ok).toBe(false);
    expect(result.error).toBe('SIGNATURE_INVALID');
  });

  it('returns SIGNATURE_INVALID when valid signature is replayed with a changed body', async () => {
    const ts = makeTimestamp();
    const originalSig = signGenericHmac(SECRET, ts, deliveryId, body.toString());
    const tamperedBody = Buffer.from(JSON.stringify({ ...bodyObj, orderId: 'ord-tampered' }));
    const result = await verifyGenericHmac(
      tamperedBody,
      {
        'x-gateway-signature': originalSig,
        'x-gateway-timestamp': ts,
        'x-gateway-delivery-id': deliveryId,
        'content-type': 'application/json',
      },
      SECRET
    );
    expect(result.ok).toBe(false);
    expect(result.error).toBe('SIGNATURE_INVALID');
  });

  it('rejects delivery ID containing "." with EVENT_ID_INVALID', async () => {
    const ts = makeTimestamp();
    const badId = 'part1.part2';
    const result = await verifyGenericHmac(body, validHeaders(ts, { 'x-gateway-delivery-id': badId }), SECRET);
    expect(result.ok).toBe(false);
    expect(result.error).toBe('EVENT_ID_INVALID');
  });

  it.each([
    ['space', 'delivery 001'],
    ['slash', 'delivery/001'],
    ['colon', 'urn:vendor:123'],
    ['under 8 chars', 'abc1234'],
    ['over 128 chars', 'a'.repeat(129)],
  ])('rejects invalid delivery ID (%s) with EVENT_ID_INVALID', async (_label, badId) => {
    const ts = makeTimestamp();
    const result = await verifyGenericHmac(body, validHeaders(ts, { 'x-gateway-delivery-id': badId }), SECRET);
    expect(result.ok).toBe(false);
    expect(result.error).toBe('EVENT_ID_INVALID');
  });

  it('accepts delivery IDs of exactly 8 and 128 valid characters', async () => {
    const ts = makeTimestamp();
    for (const id of ['abcd_123', 'A'.repeat(128)]) {
      const result = await verifyGenericHmac(body, validHeaders(ts, { 'x-gateway-delivery-id': id }), SECRET);
      expect(result.ok).toBe(true);
      expect(result.eventId).toBe(id);
    }
  });

  it('computes HMAC over exact rawBody bytes', async () => {
    const ts = makeTimestamp();
    const rawBytes = Buffer.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d]);
    const sig =
      'sha256=' +
      crypto
        .createHmac('sha256', SECRET)
        .update(Buffer.concat([Buffer.from(`${ts}.${deliveryId}.`), rawBytes]))
        .digest('hex');
    const result = await verifyGenericHmac(
      rawBytes,
      {
        'x-gateway-signature': sig,
        'x-gateway-timestamp': ts,
        'x-gateway-delivery-id': deliveryId,
        'content-type': 'application/json',
      },
      SECRET
    );
    expect(result.ok).toBe(true);
  });

  describe('secret rotation candidates', () => {
    const CURRENT = 'generic-current-secret-at-least-32-bytes!';
    const PREVIOUS = 'generic-previous-secret-at-least-32-bytes';
    const candidates = [
      { label: 'current', value: CURRENT },
      { label: 'previous', value: PREVIOUS },
    ];

    it('accepts signature from current candidate and returns matchedSecret=current', async () => {
      const ts = makeTimestamp();
      const h = validHeaders(ts, { 'x-gateway-signature': signGenericHmac(CURRENT, ts, deliveryId, body.toString()) });
      const result = await verifyGenericHmac(body, h, candidates);
      expect(result.ok).toBe(true);
      expect(result.matchedSecret).toBe('current');
    });

    it('accepts signature from previous candidate during rotation and returns matchedSecret=previous', async () => {
      const ts = makeTimestamp();
      const h = validHeaders(ts, { 'x-gateway-signature': signGenericHmac(PREVIOUS, ts, deliveryId, body.toString()) });
      const result = await verifyGenericHmac(body, h, candidates);
      expect(result.ok).toBe(true);
      expect(result.matchedSecret).toBe('previous');
    });

    it('rejects previous secret when no rotation list is passed', async () => {
      const ts = makeTimestamp();
      const h = validHeaders(ts, { 'x-gateway-signature': signGenericHmac(PREVIOUS, ts, deliveryId, body.toString()) });
      const result = await verifyGenericHmac(body, h, CURRENT);
      expect(result.ok).toBe(false);
      expect(result.error).toBe('SIGNATURE_INVALID');
    });

    it('rejects wrong secret and tampered body/timestamp/deliveryId during rotation', async () => {
      const ts = makeTimestamp();
      const hWrong = validHeaders(ts, {
        'x-gateway-signature': signGenericHmac('wrong-generic-secret-at-least-32-bytes!!', ts, deliveryId, body.toString()),
      });
      expect((await verifyGenericHmac(body, hWrong, candidates)).error).toBe('SIGNATURE_INVALID');

      const prevSig = signGenericHmac(PREVIOUS, ts, deliveryId, body.toString());
      expect(
        (
          await verifyGenericHmac(
            Buffer.from(JSON.stringify({ ...bodyObj, orderId: 'ord-tampered' })),
            validHeaders(ts, { 'x-gateway-signature': prevSig }),
            candidates
          )
        ).error
      ).toBe('SIGNATURE_INVALID');

      expect(
        (
          await verifyGenericHmac(
            body,
            {
              'x-gateway-signature': prevSig,
              'x-gateway-timestamp': String(Number(ts) + 1),
              'x-gateway-delivery-id': deliveryId,
              'content-type': 'application/json',
            },
            candidates
          )
        ).error
      ).toBe('SIGNATURE_INVALID');

      expect(
        (
          await verifyGenericHmac(
            body,
            {
              'x-gateway-signature': prevSig,
              'x-gateway-timestamp': ts,
              'x-gateway-delivery-id': 'other-delivery-id',
              'content-type': 'application/json',
            },
            candidates
          )
        ).error
      ).toBe('SIGNATURE_INVALID');
    });

    it('computes HMAC and timingSafeEqual for EVERY candidate without early exit', async () => {
      const ts = makeTimestamp();
      const h = validHeaders(ts, { 'x-gateway-signature': signGenericHmac(CURRENT, ts, deliveryId, body.toString()) });
      const hmacSpy = vi.spyOn(crypto, 'createHmac');
      const eqSpy = vi.spyOn(crypto, 'timingSafeEqual');
      try {
        const result = await verifyGenericHmac(body, h, candidates);
        expect(result.ok).toBe(true);
        expect(result.matchedSecret).toBe('current');
        expect(hmacSpy.mock.calls.length).toBe(2);
        expect(eqSpy.mock.calls.length).toBe(2);
      } finally {
        hmacSpy.mockRestore();
        eqSpy.mockRestore();
      }
    });
  });
});
