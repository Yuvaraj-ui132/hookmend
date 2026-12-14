/**
 * packages/common/test/downstreamUrl.test.js
 * Unit tests for validateDownstreamUrl (D39).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { validateDownstreamUrl, isBlockedAddress } from '../src/downstreamUrl.js';

describe('validateDownstreamUrl', () => {
  // ── Non-HTTP schemes rejected ──────────────────────────────────────────────
  it('rejects ftp:// scheme', () => {
    expect(validateDownstreamUrl('ftp://example.com/webhook', {})).not.toBeNull();
  });

  it('accepts http:// public URL', () => {
    expect(validateDownstreamUrl('http://api.example.com/webhook', {})).toBeNull();
  });

  it('accepts https:// public URL', () => {
    expect(validateDownstreamUrl('https://hooks.example.com/receive', {})).toBeNull();
  });

  // ── 169.254.x.x always rejected (link-local / IMDS) ──────────────────────
  it('always rejects 169.254.0.1 (link-local)', () => {
    expect(validateDownstreamUrl('http://169.254.0.1/path', {})).not.toBeNull();
  });

  it('always rejects 169.254.169.254 (AWS IMDS)', () => {
    expect(validateDownstreamUrl('http://169.254.169.254/latest/meta-data/', {})).not.toBeNull();
  });

  it('always rejects metadata.google.internal', () => {
    expect(validateDownstreamUrl('http://metadata.google.internal/computeMetadata/v1/', {})).not.toBeNull();
  });

  it('always rejects http://[::ffff:169.254.169.254]/latest/meta-data/ and hex-mapped IPv4-mapped IMDS URLs', () => {
    expect(validateDownstreamUrl('http://[::ffff:169.254.169.254]/latest/meta-data/', {})).not.toBeNull();
    expect(validateDownstreamUrl('http://[::ffff:a9fe:a9fe]/latest/meta-data/', {})).not.toBeNull();
    expect(validateDownstreamUrl('http://[::ffff:169.254.169.254]/latest/meta-data/', {
      NODE_ENV: 'production',
      ALLOW_PRIVATE_DOWNSTREAM: true,
    })).not.toBeNull();
  });

  it('always rejects CGNAT http://100.64.0.1/ and multicast/reserved IPv4 URLs', () => {
    expect(validateDownstreamUrl('http://100.64.0.1/', {})).not.toBeNull();
    expect(validateDownstreamUrl('http://100.100.100.200/latest/meta-data/', { NODE_ENV: 'production' })).not.toBeNull();
    expect(validateDownstreamUrl('http://224.0.0.1/hook', {})).not.toBeNull();
    expect(validateDownstreamUrl('http://240.0.0.1/hook', {})).not.toBeNull();
  });

  // ── Loopback always rejected in production ─────────────────────────────────
  it('rejects loopback 127.0.0.1 in production', () => {
    expect(validateDownstreamUrl('http://127.0.0.1/hook', { NODE_ENV: 'production' })).not.toBeNull();
  });

  it('rejects localhost in production', () => {
    expect(validateDownstreamUrl('http://localhost/hook', { NODE_ENV: 'production' })).not.toBeNull();
  });

  // ── Private ranges rejected in production unless ALLOW_PRIVATE_DOWNSTREAM ──
  it('rejects 10.0.0.1 in production', () => {
    expect(validateDownstreamUrl('http://10.0.0.1/hook', { NODE_ENV: 'production' })).not.toBeNull();
  });

  it('rejects 172.16.0.1 in production', () => {
    expect(validateDownstreamUrl('http://172.16.0.1/hook', { NODE_ENV: 'production' })).not.toBeNull();
  });

  it('rejects 192.168.1.1 in production', () => {
    expect(validateDownstreamUrl('http://192.168.1.1/hook', { NODE_ENV: 'production' })).not.toBeNull();
  });

  it('allows 10.0.0.1 in production with ALLOW_PRIVATE_DOWNSTREAM=true', () => {
    expect(validateDownstreamUrl('http://10.0.0.1/hook', {
      NODE_ENV: 'production',
      ALLOW_PRIVATE_DOWNSTREAM: true,
    })).toBeNull();
  });

  it('allows 192.168.1.1 in development without flag', () => {
    expect(validateDownstreamUrl('http://192.168.1.1/hook', { NODE_ENV: 'development' })).toBeNull();
  });

  it('treats unset or misspelled NODE_ENV as production and rejects localhost/private URLs', () => {
    expect(validateDownstreamUrl('http://localhost/hook', {})).not.toBeNull();
    expect(validateDownstreamUrl('http://127.0.0.1/hook', { NODE_ENV: 'staging' })).not.toBeNull();
    expect(validateDownstreamUrl('http://192.168.1.1/hook', { NODE_ENV: 'Development' })).not.toBeNull();
    expect(validateDownstreamUrl('http://localhost/hook', { NODE_ENV: 'test' })).toBeNull();
  });

  // ── Invalid URL ────────────────────────────────────────────────────────────
  it('rejects invalid URL string', () => {
    expect(validateDownstreamUrl('not-a-url', {})).not.toBeNull();
  });

  it('rejects empty string', () => {
    expect(validateDownstreamUrl('', {})).not.toBeNull();
  });

  // ── 172.31.x.x boundary (within 172.16/12) ────────────────────────────────
  it('rejects 172.31.0.1 in production', () => {
    expect(validateDownstreamUrl('http://172.31.0.1/hook', { NODE_ENV: 'production' })).not.toBeNull();
  });

  it('allows 172.15.0.1 in production (not in 172.16/12)', () => {
    expect(validateDownstreamUrl('http://172.15.0.1/hook', { NODE_ENV: 'production' })).toBeNull();
  });

  // ── Embedded credentials (userinfo) rejected ─────────────────────────────
  it('rejects URLs with embedded credentials (userinfo)', () => {
    expect(validateDownstreamUrl('http://user:pass@example.com/webhook', {})).not.toBeNull();
    expect(validateDownstreamUrl('https://admin@example.com/webhook', {})).not.toBeNull();
  });
});

describe('isBlockedAddress', () => {
  it('blocks IPv4 loopback 127.0.0.0/8 in production', () => {
    expect(isBlockedAddress('127.0.0.1', { production: true })).toBe(true);
    expect(isBlockedAddress('127.255.255.254', { production: true })).toBe(true);
  });

  it('blocks private IPv4 ranges in production', () => {
    expect(isBlockedAddress('10.0.0.1', { production: true })).toBe(true);
    expect(isBlockedAddress('172.16.0.1', { production: true })).toBe(true);
    expect(isBlockedAddress('172.31.255.255', { production: true })).toBe(true);
    expect(isBlockedAddress('192.168.1.1', { production: true })).toBe(true);
  });

  it('always blocks 169.254.0.0/16 (link-local / IMDS) in all environments', () => {
    expect(isBlockedAddress('169.254.169.254', { production: false })).toBe(true);
    expect(isBlockedAddress('169.254.0.1', { production: true, allowPrivate: true })).toBe(true);
    expect(isBlockedAddress('169.254.1.1', { production: false, allowPrivate: true })).toBe(true);
  });

  it('blocks 0.0.0.0 in all environments', () => {
    expect(isBlockedAddress('0.0.0.0', { production: true })).toBe(true);
    expect(isBlockedAddress('0.0.0.0', { production: false })).toBe(true);
  });

  it('blocks IPv6 loopback ::1 in production', () => {
    expect(isBlockedAddress('::1', { production: true })).toBe(true);
    expect(isBlockedAddress('::', { production: true })).toBe(true);
  });

  it('blocks IPv6 unique local fc00::/7 in production', () => {
    expect(isBlockedAddress('fc00::1', { production: true })).toBe(true);
    expect(isBlockedAddress('fd12:3456:789a::1', { production: true })).toBe(true);
  });

  it('blocks IPv6 link-local fe80::/10 in production', () => {
    expect(isBlockedAddress('fe80::1', { production: true })).toBe(true);
    expect(isBlockedAddress('fe80::1234:5678', { production: true })).toBe(true);
  });

  it('blocks IPv4-mapped IPv6 addresses for blocked targets including hex-mapped IMDS and CGNAT', () => {
    expect(isBlockedAddress('::ffff:10.0.0.1', { production: true })).toBe(true);
    expect(isBlockedAddress('::ffff:127.0.0.1', { production: true })).toBe(true);
    expect(isBlockedAddress('::ffff:169.254.1.1', { production: false })).toBe(true);
    expect(isBlockedAddress('::ffff:169.254.169.254', { production: false })).toBe(true);
    expect(isBlockedAddress('::ffff:a9fe:a9fe', { production: false })).toBe(true);
    expect(isBlockedAddress('0:0:0:0:0:ffff:a9fe:a9fe', { production: false })).toBe(true);
    expect(isBlockedAddress('::ffff:100.64.0.1', { production: false })).toBe(true);
    expect(isBlockedAddress('::ffff:6440:0001', { production: true })).toBe(true);
    expect(isBlockedAddress('::ffff:192.168.1.1', { production: true })).toBe(true);
    expect(isBlockedAddress('::ffff:172.16.0.1', { production: true })).toBe(true);
    expect(isBlockedAddress('::ffff:0.0.0.0', { production: true })).toBe(true);
    expect(isBlockedAddress('100.64.0.1', { production: false })).toBe(true);
    expect(isBlockedAddress('ff02::1', { production: false })).toBe(true);
  });

  it('allows public IPv4 and IPv6 addresses', () => {
    expect(isBlockedAddress('8.8.8.8', { production: true })).toBe(false);
    expect(isBlockedAddress('1.1.1.1', { production: true })).toBe(false);
    expect(isBlockedAddress('93.184.216.34', { production: true })).toBe(false);
    expect(isBlockedAddress('2607:f8b0:4005:805::200e', { production: true })).toBe(false);
  });

  it('allows loopback and private ranges in non-production or with allowPrivate=true', () => {
    expect(isBlockedAddress('127.0.0.1', { production: false })).toBe(false);
    expect(isBlockedAddress('10.0.0.1', { production: false })).toBe(false);
    expect(isBlockedAddress('192.168.1.1', { production: false })).toBe(false);
    expect(isBlockedAddress('::1', { production: false })).toBe(false);
    expect(isBlockedAddress('127.0.0.1', { production: true, allowPrivate: true })).toBe(false);
    expect(isBlockedAddress('10.0.0.1', { production: true, allowPrivate: true })).toBe(false);
  });
});
