/**
 * adapters/secretCandidates.js — Shared constant-time HMAC verification helper
 * supporting either a single secret string or an ordered candidate list during
 * secret rotation (D59).
 */

import crypto from 'node:crypto';

/**
 * Normalizes a single secret string or candidate list into validated entries.
 *
 * @param {string | Array<{ label: 'current'|'previous', value: string }>} secretOrCandidates
 * @returns {Array<{ label: 'current'|'previous', value: string }>}
 */
export function normalizeSecretCandidates(secretOrCandidates) {
  if (typeof secretOrCandidates === 'string') {
    return secretOrCandidates.length > 0 ? [{ label: 'current', value: secretOrCandidates }] : [];
  }
  if (!Array.isArray(secretOrCandidates)) {
    return [];
  }
  return secretOrCandidates.filter(
    (c) =>
      c &&
      typeof c === 'object' &&
      (c.label === 'current' || c.label === 'previous') &&
      typeof c.value === 'string' &&
      c.value.length > 0
  );
}

/**
 * Computes HMAC-SHA256 for EVERY candidate (no early exit) and compares each
 * digest in constant time over equal-length buffers. Never branches on secret values.
 *
 * @param {Buffer} signingInput
 * @param {Buffer} received
 * @param {string | Array<{ label: 'current'|'previous', value: string }>} secretOrCandidates
 * @returns {'current' | 'previous' | null}
 */
export function verifyHmacCandidates(signingInput, received, secretOrCandidates) {
  const candidates = normalizeSecretCandidates(secretOrCandidates);
  let matchedLabel = null;

  for (const candidate of candidates) {
    const expected = crypto.createHmac('sha256', candidate.value).update(signingInput).digest();
    const isEqual =
      expected.length === received.length && crypto.timingSafeEqual(expected, received);
    if (isEqual && matchedLabel === null) {
      matchedLabel = candidate.label;
    }
  }

  return matchedLabel;
}
