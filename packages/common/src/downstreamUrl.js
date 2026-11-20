/**
 * packages/common/src/downstreamUrl.js
 * D39 & D57: Shared downstream URL and connect-time IP validator.
 *
 * Rules:
 * - Must parse as http or https scheme
 * - Rejects embedded credentials (username/password)
 * - ALWAYS rejects 169.254.0.0/16 (link-local / IMDS) and ::ffff:169.254.0.0/16 in all environments
 * - ALWAYS rejects 0.0.0.0 (unspecified) in all environments
 * - ALWAYS rejects host "metadata.google.internal"
 * - Rejects loopback (127.0.0.0/8, ::1, localhost) in production unless ALLOW_PRIVATE_DOWNSTREAM=true
 * - Rejects private ranges (10/8, 172.16/12, 192.168/16) in production unless ALLOW_PRIVATE_DOWNSTREAM=true
 * - Rejects IPv6 unique local (fc00::/7) and link-local (fe80::/10) in production unless ALLOW_PRIVATE_DOWNSTREAM=true
 */

import net from 'node:net';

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
  if (!ip || typeof ip !== 'string') return true;

  let cleanIp = ip.trim().toLowerCase();
  if (cleanIp.startsWith('[') && cleanIp.endsWith(']')) {
    cleanIp = cleanIp.slice(1, -1);
  }

  // Handle IPv4-mapped IPv6 (e.g. ::ffff:10.0.0.1 or ::ffff:127.0.0.1)
  const mappedMatch = cleanIp.match(/^(?:::ffff:|(?:0+:){5}ffff:)(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (mappedMatch) {
    cleanIp = mappedMatch[1];
  }

  const ver = net.isIP(cleanIp);
  if (!ver) return true; // Invalid IP format is treated as blocked

  if (ver === 4) {
    const parts = cleanIp.split('.').map(Number);
    const [a, b] = parts;

    // 0.0.0.0/8 (unspecified / current network) -> always blocked
    if (a === 0) return true;

    // 169.254.0.0/16 (link-local / IMDS) -> always blocked in all environments
    if (a === 169 && b === 254) return true;

    // Loopback 127.0.0.0/8 -> blocked in production unless allowPrivate
    if (a === 127) {
      return Boolean(production && !allowPrivate);
    }

    // Private IPv4: 10/8, 172.16/12, 192.168/16 -> blocked in production unless allowPrivate
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) {
      return Boolean(production && !allowPrivate);
    }

    return false;
  }

  if (ver === 6) {
    // Unspecified (::) or loopback (::1)
    if (cleanIp === '::' || cleanIp === '::1' || cleanIp === '0:0:0:0:0:0:0:1' || cleanIp === '0:0:0:0:0:0:0:0') {
      return Boolean(production && !allowPrivate);
    }

    // Unique local fc00::/7 (fc00:: - fdff::)
    if (/^f[cd][0-9a-f]{2}:/i.test(cleanIp) || cleanIp.startsWith('fc') || cleanIp.startsWith('fd')) {
      return Boolean(production && !allowPrivate);
    }

    // Link-local fe80::/10 (fe80:: - febf::)
    if (/^fe[89ab]/i.test(cleanIp)) {
      return Boolean(production && !allowPrivate);
    }

    return false;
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

  const host = parsed.hostname.toLowerCase();

  // Always reject metadata.google.internal
  if (host === 'metadata.google.internal') {
    return 'downstreamUrl host "metadata.google.internal" is always forbidden';
  }

  const isProduction = config.NODE_ENV === 'production';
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
