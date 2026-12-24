/**
 * adapters/generic-hmac.js — Generic HMAC webhook adapter.
 *
 * Signs `${timestamp}.${deliveryId}.${rawBody}` for replay and delivery-ID-binding resistance.
 * Enforces timestamp tolerance window (past AND future).
 *
 * @param {Buffer} rawBody
 * @param {Object} headers - lowercased header map
 * @param {string} secret
 * @returns {Promise<{ok:boolean, eventId:string|null, eventType:string|null, timestamp:number|null, error:string|null}>}
 */

import { createHmac, timingSafeEqual } from 'node:crypto';

export const SIG_HEADER = 'x-gateway-signature';
export const TS_HEADER = 'x-gateway-timestamp';
export const DELIVERY_HEADER = 'x-gateway-delivery-id';
const SIG_RE = /^sha256=[0-9a-f]{64}$/;
const DELIVERY_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;

export async function verify(rawBody, headers, secret) {
  const sigHeader = headers[SIG_HEADER];

  if (!sigHeader) {
    return fail('SIGNATURE_MISSING');
  }

  if (!SIG_RE.test(sigHeader)) {
    return fail('SIGNATURE_FORMAT');
  }

  const tsHeader = headers[TS_HEADER];
  if (tsHeader === undefined || tsHeader === null || tsHeader === '') {
    return fail('TIMESTAMP_MISSING');
  }

  const tsNum = Number(tsHeader);
  if (!Number.isInteger(tsNum) || !Number.isFinite(tsNum)) {
    return fail('TIMESTAMP_INVALID');
  }

  // Tolerance: reject stale AND future timestamps
  const toleranceMs = parseInt(process.env.TIMESTAMP_TOLERANCE_SECONDS || '300', 10) * 1000;
  if (Math.abs(Date.now() - tsNum) > toleranceMs) {
    return fail('TIMESTAMP_STALE');
  }

  const deliveryId = headers[DELIVERY_HEADER];
  if (!deliveryId) {
    return fail('EVENT_ID_MISSING');
  }
  if (typeof deliveryId !== 'string' || !DELIVERY_ID_RE.test(deliveryId)) {
    return fail('EVENT_ID_INVALID');
  }

  // Compute expected HMAC over "${timestamp}.${deliveryId}.${rawBody}" using exact raw bytes
  const signingInput = Buffer.concat([Buffer.from(`${tsHeader}.${deliveryId}.`), rawBody]);
  const expected = createHmac('sha256', secret).update(signingInput).digest();
  const received = Buffer.from(sigHeader.slice(7), 'hex'); // strip "sha256="

  if (expected.length !== received.length || !timingSafeEqual(expected, received)) {
    return fail('SIGNATURE_INVALID');
  }

  return {
    ok: true,
    eventId: deliveryId,
    eventType: null, // read from body.event after parse in route
    timestamp: tsNum,
    error: null,
  };
}

function fail(error) {
  return { ok: false, eventId: null, eventType: null, timestamp: null, error };
}
