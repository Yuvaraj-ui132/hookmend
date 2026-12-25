/**
 * outgoingSecret.js — AES-256-GCM encryption for optional per-source outgoing signing secrets.
 *
 * Stored envelope format:
 *   { v: 1, iv: <12-byte base64>, tag: <16-byte base64>, ct: <ciphertext base64> }
 *
 * Key comes strictly from OUTGOING_SECRETS_KEY (32 bytes, standard base64 encoded).
 * Never include plaintext secrets or key material in thrown error messages.
 */

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const ALGORITHM = 'aes-256-gcm';
const ENVELOPE_VERSION = 1;
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const STRICT_BASE64_RE = /^[A-Za-z0-9+/]+=*$/;

/**
 * Generates a new 32-byte random outgoing signing secret encoded as base64url (43 chars).
 *
 * @returns {string}
 */
export function generateOutgoingSecret() {
  return randomBytes(32).toString('base64url');
}

/**
 * Parses and validates OUTGOING_SECRETS_KEY as an exact 32-byte base64 value.
 * Throws a generic error without echoing the raw value.
 *
 * @param {string | undefined} rawKey
 * @returns {Buffer}
 */
export function parseOutgoingSecretsKey(rawKey) {
  if (typeof rawKey !== 'string') {
    throw new Error('OUTGOING_SECRETS_KEY must be set to a 32-byte base64 string');
  }
  const trimmed = rawKey.trim();
  if (!trimmed || !STRICT_BASE64_RE.test(trimmed) || trimmed.length % 4 !== 0) {
    throw new Error('OUTGOING_SECRETS_KEY must be a valid 32-byte base64 string');
  }
  const buf = Buffer.from(trimmed, 'base64');
  if (buf.length !== KEY_BYTES) {
    throw new Error('OUTGOING_SECRETS_KEY must decode to exactly 32 bytes');
  }
  if (buf.toString('base64') !== trimmed) {
    throw new Error('OUTGOING_SECRETS_KEY must be a canonical 32-byte base64 string');
  }
  return buf;
}

/**
 * Encrypts a plaintext outgoing signing secret using AES-256-GCM with a fresh random 12-byte IV.
 *
 * @param {string} plaintext
 * @param {string | undefined} rawKey
 * @returns {{ v: number, iv: string, tag: string, ct: string }}
 */
export function encryptOutgoingSecret(plaintext, rawKey) {
  if (typeof plaintext !== 'string' || plaintext.length === 0) {
    throw new Error('Outgoing secret plaintext must be a non-empty string');
  }
  const key = parseOutgoingSecretsKey(rawKey);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    v: ENVELOPE_VERSION,
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ct: ct.toString('base64'),
  };
}

/**
 * Decrypts a stored outgoingSecretEnc envelope using AES-256-GCM.
 * Fails closed on invalid key, malformed envelope, or authentication failure.
 *
 * @param {{ v?: number, iv?: string, tag?: string, ct?: string }} envelope
 * @param {string | undefined} rawKey
 * @returns {string}
 */
export function decryptOutgoingSecret(envelope, rawKey) {
  const key = parseOutgoingSecretsKey(rawKey);
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    throw new Error('Invalid encrypted outgoing secret envelope');
  }
  if (envelope.v !== ENVELOPE_VERSION) {
    throw new Error('Unsupported encrypted outgoing secret envelope version');
  }
  if (
    typeof envelope.iv !== 'string' ||
    typeof envelope.tag !== 'string' ||
    typeof envelope.ct !== 'string'
  ) {
    throw new Error('Malformed encrypted outgoing secret envelope');
  }

  const iv = Buffer.from(envelope.iv, 'base64');
  const tag = Buffer.from(envelope.tag, 'base64');
  const ct = Buffer.from(envelope.ct, 'base64');
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES || ct.length === 0) {
    throw new Error('Malformed encrypted outgoing secret envelope');
  }

  try {
    const decipher = createDecipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ct), decipher.final()]);
    return plaintext.toString('utf8');
  } catch {
    throw new Error('Failed to decrypt outgoing secret');
  }
}

/**
 * Fails closed at startup if any source stores an encrypted outgoing secret
 * while OUTGOING_SECRETS_KEY is missing or invalid.
 *
 * @param {import('mongodb').Db} db
 * @param {string | undefined} rawKey
 * @returns {Promise<void>}
 */
export async function assertOutgoingSecretsKeyReady(db, rawKey) {
  if (!db) return;
  const existing = await db.collection('sources').findOne(
    { outgoingSecretEnc: { $exists: true, $ne: null } },
    { projection: { _id: 1 } }
  );
  if (existing) {
    parseOutgoingSecretsKey(rawKey);
  }
}
