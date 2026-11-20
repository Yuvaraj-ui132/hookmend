/**
 * delivery.js — Downstream HTTP webhook delivery.
 *
 * D12 & D57: Downstream delivery with DNS pinning and SSRF protection.
 * - Resolves hostname and validates all addresses with isBlockedAddress.
 * - Pins TCP connection to the validated address via undici Agent connect lookup.
 * - Rejects 3xx redirects (redirect: manual) with code DOWNSTREAM_REDIRECT.
 * - Rejects embedded credentials (userinfo) and non-http(s) schemes with DOWNSTREAM_BLOCKED.
 * - Rejects 169.254.0.0/16, metadata.google.internal, and 0.0.0.0 in all environments.
 * - Rejects private ranges and loopback in production unless ALLOW_PRIVATE_DOWNSTREAM=true.
 * - 2xx = delivered; 5xx, 408, 429, network error = retryable; any other 4xx/3xx/blocked = non-retryable.
 */

import net from 'node:net';
import dns from 'node:dns';
import { Agent } from 'undici';
import { isBlockedAddress } from '@hookmend/common';

/**
 * Computes exponential backoff: min(2^attemptsMade * baseMs, maxMs)
 *
 * @param {number} attemptsMade
 * @param {number} baseMs
 * @param {number} maxMs
 * @returns {number}
 */
export function computeBackoff(attemptsMade, baseMs = 1000, maxMs = 30000) {
  const delay = Math.pow(2, attemptsMade) * baseMs;
  return Math.min(delay, maxMs);
}

/**
 * Classifies HTTP response status code and network delivery errors.
 *
 * @param {number} [status]
 * @param {object} [options]
 * @param {boolean} [options.networkError=false]
 * @param {Error|null} [options.error=null]
 * @returns {{ delivered: boolean, retryable: boolean }}
 */
export function classifyDeliveryResponse(status, { networkError = false, error = null } = {}) {
  if (error?.code === 'DOWNSTREAM_BLOCKED' || error?.code === 'DOWNSTREAM_REDIRECT') {
    return { delivered: false, retryable: false };
  }
  if (status >= 300 && status < 400) {
    return { delivered: false, retryable: false };
  }
  if (networkError || !status || status === 0) {
    return { delivered: false, retryable: true };
  }
  if (status >= 200 && status < 300) {
    return { delivered: true, retryable: false };
  }
  if (status >= 500 || status === 408 || status === 429) {
    return { delivered: false, retryable: true };
  }
  return { delivered: false, retryable: false };
}

/**
 * Creates an undici Agent with a custom connect lookup that validates all resolved
 * IP addresses against isBlockedAddress and pins the socket to the validated addresses.
 *
 * @param {object} options
 * @param {boolean} options.production
 * @param {boolean} options.allowPrivate
 * @param {Function} [options.lookup]
 * @returns {Agent}
 */
export function createPinnedAgent({ production = false, allowPrivate = false, lookup = dns.lookup } = {}) {
  return new Agent({
    connect: {
      lookup: (hostname, options, callback) => {
        lookup(hostname, { ...options, all: true }, (err, addresses) => {
          if (err) return callback(err);

          const addrs = Array.isArray(addresses)
            ? addresses
            : [{ address: addresses, family: net.isIP(addresses) || 4 }];

          for (const addr of addrs) {
            const ip = typeof addr === 'string' ? addr : addr.address;
            if (isBlockedAddress(ip, { production, allowPrivate })) {
              const blockedErr = new Error('Delivery blocked: downstream address is forbidden');
              blockedErr.code = 'DOWNSTREAM_BLOCKED';
              blockedErr.retryable = false;
              return callback(blockedErr);
            }
          }

          callback(null, addrs);
        });
      },
    },
  });
}

/**
 * Delivers an event payload to a source's downstreamUrl with DNS pinning and redirect guards.
 *
 * @param {object} params
 * @param {object} params.event
 * @param {object} params.source
 * @param {number} [params.attempt=1]
 * @param {Function} [params.fetch]
 * @param {number} [params.timeoutMs=10000]
 * @param {object} [params.config={}]
 * @param {Function} [params.lookup]
 * @returns {Promise<{ status: number }>}
 */
export async function deliverEvent({
  event,
  source,
  attempt = 1,
  fetch: fetchImpl,
  timeoutMs = 10000,
  config = {},
  lookup,
}) {
  const signal = AbortSignal.timeout(timeoutMs);

  // 1. URL parsing & scheme / credential checks
  let parsedUrl;
  try {
    parsedUrl = new URL(source.downstreamUrl);
  } catch {
    const err = new Error('Invalid downstream URL');
    err.code = 'DOWNSTREAM_BLOCKED';
    err.retryable = false;
    throw err;
  }

  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    const err = new Error('Invalid downstream protocol scheme');
    err.code = 'DOWNSTREAM_BLOCKED';
    err.retryable = false;
    throw err;
  }

  // Reject embedded credentials (userinfo)
  if (parsedUrl.username || parsedUrl.password) {
    const err = new Error('Embedded credentials not allowed');
    err.code = 'DOWNSTREAM_BLOCKED';
    err.retryable = false;
    throw err;
  }

  const host = parsedUrl.hostname.toLowerCase();
  if (host === 'metadata.google.internal') {
    const err = new Error('Delivery to metadata.google.internal is forbidden');
    err.code = 'DOWNSTREAM_BLOCKED';
    err.retryable = false;
    throw err;
  }

  const isProduction = (config.NODE_ENV || process.env.NODE_ENV) === 'production';
  const allowPrivate = config.ALLOW_PRIVATE_DOWNSTREAM === true || process.env.ALLOW_PRIVATE_DOWNSTREAM === 'true';

  let cleanHost = host;
  if (cleanHost.startsWith('[') && cleanHost.endsWith(']')) {
    cleanHost = cleanHost.slice(1, -1);
  }

  // If host is an IP literal
  if (net.isIP(cleanHost)) {
    if (isBlockedAddress(cleanHost, { production: isProduction, allowPrivate })) {
      const err = new Error('Delivery blocked: downstream address is forbidden');
      err.code = 'DOWNSTREAM_BLOCKED';
      err.retryable = false;
      throw err;
    }
  }

  // If custom lookup is injected, perform address validation
  if (lookup && !net.isIP(cleanHost)) {
    await new Promise((resolve, reject) => {
      lookup(cleanHost, { all: true }, (err, addresses) => {
        if (err) return reject(err);
        const addrs = Array.isArray(addresses)
          ? addresses
          : [{ address: addresses, family: net.isIP(addresses) || 4 }];
        for (const addr of addrs) {
          const ip = typeof addr === 'string' ? addr : addr.address;
          if (isBlockedAddress(ip, { production: isProduction, allowPrivate })) {
            const blockedErr = new Error('Delivery blocked: downstream address is forbidden');
            blockedErr.code = 'DOWNSTREAM_BLOCKED';
            blockedErr.retryable = false;
            return reject(blockedErr);
          }
        }
        resolve(addrs);
      });
    });
  }

  // 2. Dispatch with pinned agent and manual redirect
  const agent = createPinnedAgent({
    production: isProduction,
    allowPrivate,
    lookup: lookup || dns.lookup,
  });

  const chosenFetch = fetchImpl || globalThis.fetch;

  let res;
  try {
    res = await chosenFetch(source.downstreamUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-hookmend-event-id': event.eventId,
        'x-hookmend-event-type': event.eventType,
        'x-hookmend-attempt': String(attempt),
      },
      body: JSON.stringify(event.payload),
      signal,
      redirect: 'manual',
      dispatcher: agent,
    });
  } catch (err) {
    const code = err.code || err.cause?.code;
    if (code === 'DOWNSTREAM_BLOCKED') {
      const blockedErr = new Error('Delivery blocked: downstream address is forbidden');
      blockedErr.code = 'DOWNSTREAM_BLOCKED';
      blockedErr.retryable = false;
      throw blockedErr;
    }
    if (code === 'DOWNSTREAM_REDIRECT') {
      const redErr = new Error('Downstream redirect is forbidden');
      redErr.code = 'DOWNSTREAM_REDIRECT';
      redErr.retryable = false;
      throw redErr;
    }
    throw err;
  }

  // 3. 3xx redirect detection
  if (res.status >= 300 && res.status < 400) {
    const redirectErr = new Error('Downstream redirect is forbidden');
    redirectErr.code = 'DOWNSTREAM_REDIRECT';
    redirectErr.retryable = false;
    throw redirectErr;
  }

  return { status: res.status };
}
