/**
 * adapters/generic-hmac.js — Generic HMAC webhook adapter.
 *
 * Signs `${timestamp}.${deliveryId}.${rawBody}` for replay and delivery-ID-binding resistance.
 * Enforces timestamp tolerance window (past AND future).
 *
 * @param {Buffer} rawBody
 * @param {Object} headers - lowercased header map
 * @param {string | Array<{ label: 'current'|'previous', value: string }>} secretOrCandidates
 * @param {{ now?: number | (() => number) }} [options]
 * @returns {Promise<{ok:boolean, eventId:string|null, eventType:string|null, timestamp:number|null, matchedSecret:'current'|'previous'|null, error:string|null}>}
 */

import { verifyHmacCandidates } from './secretCandidates.js';

export const SIG_HEADER = 'x-gateway-signature';
export const TS_HEADER = 'x-gateway-timestamp';
export const DELIVERY_HEADER = 'x-gateway-delivery-id';
const SIG_RE = /^sha256=[0-9a-f]{64}$/;
const DELIVERY_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;

export async function verify(rawBody, headers, secretOrCandidates, options = {}) {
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
  const nowMs =
    typeof options?.now === 'function'
      ? options.now()
      : typeof options?.now === 'number'
        ? options.now
        : Date.now();
  const toleranceMs = parseInt(process.env.TIMESTAMP_TOLERANCE_SECONDS || '300', 10) * 1000;
  if (Math.abs(nowMs - tsNum) > toleranceMs) {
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
  const received = Buffer.from(sigHeader.slice(7), 'hex'); // strip "sha256="
  const matchedSecret = verifyHmacCandidates(signingInput, received, secretOrCandidates);

  if (matchedSecret === null) {
    return fail('SIGNATURE_INVALID');
  }

  return {
    ok: true,
    eventId: deliveryId,
    eventType: null, // read from body.event after parse in route
    timestamp: tsNum,
    matchedSecret,
    error: null,
  };
}

function fail(error) {
  return { ok: false, eventId: null, eventType: null, timestamp: null, matchedSecret: null, error };
}
