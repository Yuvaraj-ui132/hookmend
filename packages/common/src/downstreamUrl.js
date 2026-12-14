/**
 * packages/common/src/downstreamUrl.js
 * D39 & D57: Shared downstream URL and connect-time IP validator.
 *
 * Rules:
 * - Must parse as http or https scheme
 * - Rejects embedded credentials (username/password)
 * - Normalizes IPv4-mapped, IPv4-compatible, IPv4-translated (::ffff:0:0:0/96),
 *   NAT64 (64:ff9b::/96), and 6to4 (2002::/16) addresses to IPv4 before checking
 * - Uses Node net.BlockList for all blocked/private ranges
 * - ALWAYS rejects 0.0.0.0/8, 100.64.0.0/10 (CGNAT), 169.254.0.0/16 (IMDS),
 *   multicast (224.0.0.0/4, ff00::/8), reserved (240.0.0.0/4), ::, fe80::/10,
 *   Teredo (2001::/32), and host "metadata.google.internal" in all environments
 * - Rejects loopback (127.0.0.0/8, ::1, localhost), RFC1918 (10/8, 172.16/12,
 *   192.168/16), 192.0.0.0/24, 198.18.0.0/15, NAT64 local-use (64:ff9b:1::/48),
 *   deprecated site-local (fec0::/10), and IPv6 unique local (fc00::/7) in
 *   production unless ALLOW_PRIVATE_DOWNSTREAM=true
 */

import net from 'node:net';
import { normalizeNodeEnv } from './constants.js';

const ALWAYS_BLOCKED_LIST = new net.BlockList();
ALWAYS_BLOCKED_LIST.addSubnet('0.0.0.0', 8, 'ipv4');
ALWAYS_BLOCKED_LIST.addSubnet('100.64.0.0', 10, 'ipv4');
ALWAYS_BLOCKED_LIST.addSubnet('169.254.0.0', 16, 'ipv4');
ALWAYS_BLOCKED_LIST.addSubnet('224.0.0.0', 4, 'ipv4');
ALWAYS_BLOCKED_LIST.addSubnet('240.0.0.0', 4, 'ipv4');
ALWAYS_BLOCKED_LIST.addAddress('::', 'ipv6');
ALWAYS_BLOCKED_LIST.addSubnet('fe80::', 10, 'ipv6');
ALWAYS_BLOCKED_LIST.addSubnet('ff00::', 8, 'ipv6');
ALWAYS_BLOCKED_LIST.addSubnet('2001::', 32, 'ipv6');

const PRIVATE_BLOCK_LIST = new net.BlockList();
PRIVATE_BLOCK_LIST.addSubnet('127.0.0.0', 8, 'ipv4');
PRIVATE_BLOCK_LIST.addSubnet('10.0.0.0', 8, 'ipv4');
PRIVATE_BLOCK_LIST.addSubnet('172.16.0.0', 12, 'ipv4');
PRIVATE_BLOCK_LIST.addSubnet('192.0.0.0', 24, 'ipv4');
PRIVATE_BLOCK_LIST.addSubnet('192.168.0.0', 16, 'ipv4');
PRIVATE_BLOCK_LIST.addSubnet('198.18.0.0', 15, 'ipv4');
PRIVATE_BLOCK_LIST.addAddress('::1', 'ipv6');
PRIVATE_BLOCK_LIST.addSubnet('64:ff9b:1::', 48, 'ipv6');
PRIVATE_BLOCK_LIST.addSubnet('fc00::', 7, 'ipv6');
PRIVATE_BLOCK_LIST.addSubnet('fec0::', 10, 'ipv6');

/**
 * Expands a valid IPv6 literal into eight 16-bit integer groups.
 * Handles compressed `::` notation and embedded dotted-quad IPv4 suffixes.
 *
 * @param {string} ip
 * @returns {number[]|null}
 */
function parseIpv6Groups(ip) {
  let working = ip;
  const lastColon = working.lastIndexOf(':');
  if (lastColon !== -1 && working.slice(lastColon + 1).includes('.')) {
    const v4Part = working.slice(lastColon + 1);
    if (!net.isIPv4(v4Part)) return null;
    const octets = v4Part.split('.').map(Number);
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    working = `${working.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const halves = working.split('::');
  if (halves.length > 2) return null;

  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
  const missing = 8 - left.length - right.length;
  if (halves.length === 1 && missing !== 0) return null;
  if (missing < 0) return null;

  const hextets = [
    ...left,
    ...Array.from({ length: missing }, () => '0'),
    ...right,
  ];
  if (hextets.length !== 8) return null;

  return hextets.map((h) => parseInt(h, 16));
}

function groupsToIpv4(hiGroup, loGroup) {
  return [
    (hiGroup >> 8) & 0xff,
    hiGroup & 0xff,
    (loGroup >> 8) & 0xff,
    loGroup & 0xff,
  ].join('.');
}

/**
 * Normalizes an IP address string and extracts embedded IPv4 addresses from
 * IPv4-mapped (::ffff:0:0/96), IPv4-translated (::ffff:0:0:0/96),
 * IPv4-compatible, NAT64 (64:ff9b::/96), and 6to4 (2002::/16) prefixes
 * before BlockList evaluation.
 *
 * @param {string} ip
 * @returns {{ ip: string, family: 'ipv4'|'ipv6' }|null}
 */
export function normalizeIpAddress(ip) {
  if (!ip || typeof ip !== 'string') return null;

  let cleanIp = ip.trim().toLowerCase();
  if (cleanIp.startsWith('[') && cleanIp.endsWith(']')) {
    cleanIp = cleanIp.slice(1, -1);
  }

  const ver = net.isIP(cleanIp);
  if (!ver) return null;

  if (ver === 4) {
    return { ip: cleanIp, family: 'ipv4' };
  }

  const groups = parseIpv6Groups(cleanIp);
  if (!groups) return null;

  const isAllZeroPrefix =
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0;

  // IPv4-mapped IPv6 (::ffff:x.x.x.x or ::ffff:xxxx:xxxx)
  const isV4Mapped = isAllZeroPrefix && groups[5] === 0xffff;
  // IPv4-compatible IPv6 (::x.x.x.x excluding unspecified :: and loopback ::1)
  const isV4Compat = isAllZeroPrefix && groups[5] === 0 && (groups[6] !== 0 || groups[7] > 1);
  // IPv4-translated SIIT (::ffff:0:0:0/96, e.g. ::ffff:0:a9fe:a9fe)
  const isV4Translated =
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0xffff &&
    groups[5] === 0;
  // NAT64 well-known prefix (64:ff9b::/96)
  const isNat64 =
    groups[0] === 0x0064 &&
    groups[1] === 0xff9b &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0;

  if (isV4Mapped || isV4Compat || isV4Translated || isNat64) {
    return { ip: groupsToIpv4(groups[6], groups[7]), family: 'ipv4' };
  }

  // 6to4 (2002::/16): embedded IPv4 sits in groups[1] and groups[2]
  if (groups[0] === 0x2002) {
    return { ip: groupsToIpv4(groups[1], groups[2]), family: 'ipv4' };
  }

  return { ip: cleanIp, family: 'ipv6' };
}

/**
 * Checks if an IP address is blocked according to environment policy.
 *
 * @param {string} ip - IP address string (IPv4 or IPv6)
 * @param {object} [options]
 * @param {boolean} [options.production=false]
 * @param {boolean} [options.allowPrivate=false]
 * @returns {boolean} true if blocked, false if allowed
 */
export function isBlockedAddress(ip, { production = false, allowPrivate = false } = {}) {
  const normalized = normalizeIpAddress(ip);
  if (!normalized) return true; // Invalid IP format is treated as blocked

  if (ALWAYS_BLOCKED_LIST.check(normalized.ip, normalized.family)) {
    return true;
  }

  if (production && !allowPrivate && PRIVATE_BLOCK_LIST.check(normalized.ip, normalized.family)) {
    return true;
  }

  return false;
}

/**
 * Validates a downstream URL at registration/update time.
 *
 * @param {string} url
 * @param {{ NODE_ENV?: string, ALLOW_PRIVATE_DOWNSTREAM?: boolean }} config
 * @returns {string|null} null if valid, error message if invalid
 */
export function validateDownstreamUrl(url, config = {}) {
  if (!url || typeof url !== 'string') {
    return 'downstreamUrl is required and must be a string';
  }

  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return `downstreamUrl is not a valid URL: "${url}"`;
  }

  // Must be http or https
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return `downstreamUrl must use http or https scheme, got "${parsed.protocol}"`;
  }

  // Embedded credentials (userinfo) forbidden
  if (parsed.username || parsed.password) {
    return 'downstreamUrl must not contain embedded credentials';
  }

  const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');

  // Always reject metadata.google.internal
  if (host === 'metadata.google.internal') {
    return 'downstreamUrl host "metadata.google.internal" is always forbidden';
  }

  const isProduction = normalizeNodeEnv(config?.NODE_ENV) === 'production';
  const allowPrivate = config.ALLOW_PRIVATE_DOWNSTREAM === true;

  // Loopback by hostname
  if (host === 'localhost') {
    if (isProduction && !allowPrivate) {
      return `downstreamUrl host "${host}" is a loopback address (forbidden in production)`;
    }
    return null;
  }

  // If host is an IP address
  let cleanHost = host;
  if (cleanHost.startsWith('[') && cleanHost.endsWith(']')) {
    cleanHost = cleanHost.slice(1, -1);
  }

  if (net.isIP(cleanHost)) {
    if (isBlockedAddress(cleanHost, { production: isProduction, allowPrivate })) {
      return `downstreamUrl host "${host}" is forbidden by security policy`;
    }
  }

  return null;
}
