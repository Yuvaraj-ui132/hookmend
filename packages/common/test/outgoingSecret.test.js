import { randomBytes } from 'node:crypto';
import { describe, it, expect } from 'vitest';
import {
  generateOutgoingSecret,
  parseOutgoingSecretsKey,
  encryptOutgoingSecret,
  decryptOutgoingSecret,
  assertOutgoingSecretsKeyReady,
} from '../src/outgoingSecret.js';

const KEY_A = randomBytes(32).toString('base64');
const KEY_B = randomBytes(32).toString('base64');

describe('outgoingSecret AES-256-GCM helper', () => {
  it('generates 32-byte base64url secrets (43 chars) without duplicates', () => {
    const s1 = generateOutgoingSecret();
    const s2 = generateOutgoingSecret();
    expect(s1).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(s2).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(s1).not.toBe(s2);
  });

  it('parses a valid 32-byte base64 key and rejects missing or wrong-length keys without echoing input', () => {
    expect(parseOutgoingSecretsKey(KEY_A)).toHaveLength(32);

    const shortKey = randomBytes(16).toString('base64');
    const longKey = randomBytes(48).toString('base64');
    const withBang = `${KEY_A.slice(0, 10)}!${KEY_A.slice(10)}`;
    const withSpace = `${KEY_A.slice(0, 10)} ${KEY_A.slice(10)}`;
    // Flip unused trailing padding bit (last char before '='): still matches base64 regex & decodes to 32 bytes
    const chars = KEY_A.split('');
    const idx = chars.length - 2; // 43rd char before '='
    const b64Alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const curPos = b64Alphabet.indexOf(chars[idx]);
    chars[idx] = b64Alphabet[curPos ^ 1];
    const nonCanonicalPadding = chars.join('');
    expect(Buffer.from(nonCanonicalPadding, 'base64')).toHaveLength(32);
    expect(nonCanonicalPadding).not.toBe(KEY_A);

    for (const bad of [
      undefined,
      null,
      '',
      'not-base64!!!',
      shortKey,
      longKey,
      withBang,
      withSpace,
      nonCanonicalPadding,
    ]) {
      let caught;
      try {
        parseOutgoingSecretsKey(bad);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeDefined();
      if (typeof bad === 'string' && bad.length > 0) {
        expect(caught.message).not.toContain(bad);
      }
    }
  });

  it('round-trips encrypt and decrypt with a fresh random 12-byte IV each time', () => {
    const plaintext = generateOutgoingSecret();
    const enc1 = encryptOutgoingSecret(plaintext, KEY_A);
    const enc2 = encryptOutgoingSecret(plaintext, KEY_A);

    expect(enc1.v).toBe(1);
    expect(Buffer.from(enc1.iv, 'base64')).toHaveLength(12);
    expect(Buffer.from(enc1.tag, 'base64')).toHaveLength(16);
    expect(enc1.iv).not.toBe(enc2.iv);
    expect(enc1.ct).not.toBe(enc2.ct);

    expect(decryptOutgoingSecret(enc1, KEY_A)).toBe(plaintext);
    expect(decryptOutgoingSecret(enc2, KEY_A)).toBe(plaintext);
  });

  it('detects tampering on ciphertext, auth tag, IV, and version', () => {
    const enc = encryptOutgoingSecret('secret-value-for-tamper-test', KEY_A);

    const flipFirstByte = (b64) => {
      const buf = Buffer.from(b64, 'base64');
      buf[0] ^= 0xff;
      return buf.toString('base64');
    };

    expect(() => decryptOutgoingSecret({ ...enc, ct: flipFirstByte(enc.ct) }, KEY_A)).toThrow(
      'Failed to decrypt outgoing secret'
    );
    expect(() => decryptOutgoingSecret({ ...enc, tag: flipFirstByte(enc.tag) }, KEY_A)).toThrow(
      'Failed to decrypt outgoing secret'
    );
    expect(() => decryptOutgoingSecret({ ...enc, iv: flipFirstByte(enc.iv) }, KEY_A)).toThrow(
      'Failed to decrypt outgoing secret'
    );
    expect(() => decryptOutgoingSecret({ ...enc, v: 2 }, KEY_A)).toThrow(
      'Unsupported encrypted outgoing secret envelope version'
    );
  });

  it('fails closed when decrypting with the wrong key', () => {
    const plaintext = generateOutgoingSecret();
    const enc = encryptOutgoingSecret(plaintext, KEY_A);
    let caught;
    try {
      decryptOutgoingSecret(enc, KEY_B);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeDefined();
    expect(caught.message).toBe('Failed to decrypt outgoing secret');
    expect(caught.message).not.toContain(plaintext);
  });

  it('assertOutgoingSecretsKeyReady allows empty DB without key and fails closed when any source has outgoingSecretEnc', async () => {
    const emptyDb = { collection: () => ({ findOne: async () => null }) };
    await expect(assertOutgoingSecretsKeyReady(emptyDb, '')).resolves.toBeUndefined();

    const populatedDb = { collection: () => ({ findOne: async () => ({ _id: 'src1' }) }) };
    await expect(assertOutgoingSecretsKeyReady(populatedDb, '')).rejects.toThrow(
      'OUTGOING_SECRETS_KEY'
    );
    await expect(assertOutgoingSecretsKeyReady(populatedDb, randomBytes(16).toString('base64'))).rejects.toThrow(
      'OUTGOING_SECRETS_KEY'
    );
    await expect(assertOutgoingSecretsKeyReady(populatedDb, KEY_A)).resolves.toBeUndefined();
  });

  it('rejects malformed outgoingSecretEnc envelope shapes', () => {
    const valid = encryptOutgoingSecret('envelope-test-secret', KEY_A);
    const badEnvelopes = [
      null,
      'not-an-object',
      [],
      { ...valid, iv: 123 },
      { ...valid, tag: null },
      { ...valid, ct: undefined },
      { ...valid, iv: randomBytes(11).toString('base64') },
      { ...valid, tag: randomBytes(15).toString('base64') },
      { ...valid, ct: '' },
    ];
    for (const env of badEnvelopes) {
      expect(() => decryptOutgoingSecret(env, KEY_A)).toThrow(/envelope/i);
    }
  });
});
