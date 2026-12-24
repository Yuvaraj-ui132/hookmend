/**
 * adapters/github.js — GitHub webhook adapter.
 *
 * Verifies x-hub-signature-256 (HMAC-SHA256 over raw body).
 * GitHub sends no timestamp; tolerance check is skipped.
 *
 * @param {Buffer} rawBody
 * @param {Object} headers - lowercased header map
 * @param {string | Array<{ label: 'current'|'previous', value: string }>} secretOrCandidates
 * @param {{ now?: number | (() => number) }} [options]
 * @returns {Promise<{ok:boolean, eventId:string|null, eventType:string|null, timestamp:number|null, matchedSecret:'current'|'previous'|null, error:string|null}>}
 */

import { verifyHmacCandidates } from './secretCandidates.js';

export const SIG_HEADER = 'x-hub-signature-256';
export const DELIVERY_HEADER = 'x-github-delivery';
export const EVENT_TYPE_HEADER = 'x-github-event';
const SIG_RE = /^sha256=[0-9a-f]{64}$/;

export async function verify(rawBody, headers, secretOrCandidates, options = {}) {
  const sigHeader = headers[SIG_HEADER];

  if (!sigHeader) {
    return fail('SIGNATURE_MISSING');
  }

  if (!SIG_RE.test(sigHeader)) {
    return fail('SIGNATURE_FORMAT');
  }

  const deliveryId = headers[DELIVERY_HEADER];
  if (!deliveryId) {
    return fail('EVENT_ID_MISSING');
  }

  const received = Buffer.from(sigHeader.slice(7), 'hex'); // strip "sha256="
  const matchedSecret = verifyHmacCandidates(rawBody, received, secretOrCandidates);

  if (matchedSecret === null) {
    return fail('SIGNATURE_INVALID');
  }

  const nowMs =
    typeof options?.now === 'function'
      ? options.now()
      : typeof options?.now === 'number'
        ? options.now
        : Date.now();

  return {
    ok: true,
    eventId: deliveryId,
    eventType: headers[EVENT_TYPE_HEADER] || null,
    timestamp: nowMs,
    matchedSecret,
    error: null,
  };
}

function fail(error) {
  return { ok: false, eventId: null, eventType: null, timestamp: null, matchedSecret: null, error };
}
