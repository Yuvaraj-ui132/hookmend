/**
 * middleware/rateLimit.js — Shared Express rate-limit factory returning flat error JSON.
 */

import { isIPv4, isIPv6 } from 'node:net';
import { rateLimit } from 'express-rate-limit';

/**
 * Parses an IPv6 string (compressed or uncompressed, with optional embedded IPv4)
 * into 8 16-bit integer hextets, or null if invalid.
 *
 * @param {string} ip
 * @returns {number[] | null}
 */
function parseIpv6Hextets(ip) {
  let normalized = ip;
  const lastColon = normalized.lastIndexOf(':');
  const lastPart = lastColon !== -1 ? normalized.slice(lastColon + 1) : '';
  if (lastPart.includes('.')) {
    if (!isIPv4(lastPart)) return null;
    const octets = lastPart.split('.').map(Number);
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = normalized.split('::');
  if (halves.length > 2) return null;

  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  if (halves.length === 1 && left.length !== 8) return null;
  if (left.length + right.length > 8) return null;

  const zerosNeeded = 8 - (left.length + right.length);
  const parts =
    halves.length === 2
      ? [...left, ...Array(zerosNeeded).fill('0'), ...right]
      : left;

  if (parts.length !== 8) return null;
  return parts.map((p) => parseInt(p, 16));
}

/**
 * Normalizes a client IP for rate-limit keys:
 * - IPv4 and IPv4-mapped IPv6 (`::ffff:a.b.c.d`) map to canonical IPv4 (`/32`)
 * - Native IPv6 addresses map to their canonical `/64` prefix
 *
 * @param {string | undefined} rawIp
 * @returns {string}
 */
export function normalizeIpKey(rawIp) {
  if (!rawIp || typeof rawIp !== 'string') return 'unknown';
  const ip = rawIp.trim().split('%')[0];

  if (isIPv4(ip)) {
    return ip;
  }

  if (isIPv6(ip)) {
    const hextets = parseIpv6Hextets(ip);
    if (!hextets) return ip;

    if (
      hextets[0] === 0 &&
      hextets[1] === 0 &&
      hextets[2] === 0 &&
      hextets[3] === 0 &&
      hextets[4] === 0 &&
      hextets[5] === 0xffff
    ) {
      const a = (hextets[6] >> 8) & 0xff;
      const b = hextets[6] & 0xff;
      const c = (hextets[7] >> 8) & 0xff;
      const d = hextets[7] & 0xff;
      return `${a}.${b}.${c}.${d}`;
    }

    return `${hextets[0].toString(16)}:${hextets[1].toString(16)}:${hextets[2].toString(16)}:${hextets[3].toString(16)}::/64`;
  }

  return ip;
}

/**
 * Creates an express-rate-limit middleware with standard headers and flat RATE_LIMITED JSON errors.
 *
 * @param {object} options
 * @param {number} [options.windowMs=60000]
 * @param {number} [options.max=100]
 * @param {(req: import('express').Request) => string} [options.keyGenerator]
 * @param {(req: import('express').Request) => boolean} [options.skip]
 * @returns {import('express').RequestHandler}
 */
export function createRateLimiter({ windowMs = 60000, max = 100, keyGenerator, skip } = {}) {
  return rateLimit({
    windowMs,
    max,
    keyGenerator: keyGenerator || ((req) => normalizeIpKey(req.ip)),
    skip,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (req, res) => {
      res.status(429).json({
        error: 'RATE_LIMITED',
        message: 'Too many requests',
        requestId: req.requestId,
      });
    },
  });
}
