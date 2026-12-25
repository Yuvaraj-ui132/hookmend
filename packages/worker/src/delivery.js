/**
 * delivery.js — Downstream HTTP webhook delivery.
 *
 * D12 & D57: Downstream delivery with DNS pinning and SSRF protection.
 * - Resolves hostname once per delivery and validates all addresses with isBlockedAddress.
 * - Pins TCP connection to the validated address via undici Agent connect lookup + undici fetch.
 * - Rejects 3xx redirects (redirect: manual) with code DOWNSTREAM_REDIRECT.
 * - Rejects embedded credentials (userinfo) and non-http(s) schemes with DOWNSTREAM_BLOCKED.
 * - Rejects 169.254.0.0/16, metadata.google.internal, and 0.0.0.0 in all environments.
 * - Rejects private ranges and loopback in production unless ALLOW_PRIVATE_DOWNSTREAM=true.
 * - 2xx = delivered; 5xx, 408, 429, network error = retryable; any other 4xx/3xx/blocked = non-retryable.
 */

import { randomUUID } from 'node:crypto';
import net from 'node:net';
import dns from 'node:dns';
import { Agent, fetch as undiciFetch } from 'undici';
import {
  isBlockedAddress,
  normalizeNodeEnv,
  signOutgoingHmac,
  decryptOutgoingSecret,
} from '@hookmend/common';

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
  if (
    error?.code === 'DOWNSTREAM_BLOCKED' ||
    error?.code === 'DOWNSTREAM_REDIRECT' ||
    error?.code === 'OUTGOING_SECRET_DECRYPT_FAILED'
  ) {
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
 * Normalizes dns.lookup output into [{ address, family }] entries.
 *
 * @param {string|Array} addresses
 * @returns {Array<{ address: string, family: number }>}
 */
function normalizeLookupAddresses(addresses) {
  const rawList = Array.isArray(addresses) ? addresses : [addresses];
  return rawList
    .filter(Boolean)
    .map((entry) => {
      if (typeof entry === 'string') {
        return { address: entry, family: net.isIP(entry) || 4 };
      }
      return {
        address: entry.address,
        family: entry.family || net.isIP(entry.address) || 4,
      };
    });
}

/**
 * Formats validated addresses for Node net.connect lookup callback
 * depending on whether options.all is requested.
 */
function deliverLookupResult(options, addrs, callback) {
  if (options?.all) {
    return callback(null, addrs);
  }
  const first = addrs[0];
  return callback(null, first.address, first.family);
}

/**
 * Wraps a DNS lookup function so a hostname resolves at most once per delivery,
 * validates every returned address with isBlockedAddress, and pins the validated set.
 */
function createSingleShotValidatedLookup({ production = false, allowPrivate = false, lookup = dns.lookup } = {}) {
  let cachedAddrs = null;

  return function validatedLookup(hostname, options, callback) {
    const opts = typeof options === 'function' ? {} : (options || {});
    const cb = typeof options === 'function' ? options : callback;

    if (cachedAddrs) {
      return deliverLookupResult(opts, cachedAddrs, cb);
    }

    lookup(hostname, { ...opts, all: true }, (err, addresses) => {
      if (err) return cb(err);

      const addrs = normalizeLookupAddresses(addresses);
      if (addrs.length === 0) {
        const emptyErr = new Error('DNS lookup returned no addresses');
        emptyErr.code = 'ENOTFOUND';
        return cb(emptyErr);
      }

      for (const addr of addrs) {
        if (isBlockedAddress(addr.address, { production, allowPrivate })) {
          const blockedErr = new Error('Delivery blocked: downstream address is forbidden');
          blockedErr.code = 'DOWNSTREAM_BLOCKED';
          blockedErr.retryable = false;
          return cb(blockedErr);
        }
      }

      cachedAddrs = addrs;
      return deliverLookupResult(opts, addrs, cb);
    });
  };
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
  const validatedLookup = createSingleShotValidatedLookup({ production, allowPrivate, lookup });
  return new Agent({
    connect: {
      lookup: validatedLookup,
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
  now = Date.now,
  db = null,
  claimId = null,
  logger = null,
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

  const host = parsedUrl.hostname.toLowerCase().replace(/\.+$/, '');
  if (host === 'metadata.google.internal') {
    const err = new Error('Delivery to metadata.google.internal is forbidden');
    err.code = 'DOWNSTREAM_BLOCKED';
    err.retryable = false;
    throw err;
  }

  const rawNodeEnv =
    config && Object.prototype.hasOwnProperty.call(config, 'NODE_ENV')
      ? config.NODE_ENV
      : process.env.NODE_ENV;
  const isProduction = normalizeNodeEnv(rawNodeEnv) === 'production';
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

  // Use a single-shot validated lookup shared between pre-check (if injected) and undici connect
  const pinnedLookup = createSingleShotValidatedLookup({
    production: isProduction,
    allowPrivate,
    lookup: lookup || dns.lookup,
  });

  // If custom lookup is injected, resolve & pin once upfront so mocked fetch paths also validate
  if (lookup && !net.isIP(cleanHost)) {
    await new Promise((resolve, reject) => {
      pinnedLookup(cleanHost, { all: true }, (err, addresses) => {
        if (err) return reject(err);
        resolve(addresses);
      });
    });
  }

  // Atomic claim guard before outbound fetch when a DB handle is supplied directly
  if (db && event?._id && !claimId) {
    const localClaimId = randomUUID();
    const claimedAt = new Date(now());
    const claimRes = await db.collection('events').findOneAndUpdate(
      {
        _id: event._id,
        status: {
          $in: ['received', 'failed', 'retry_scheduled', 'requeue_pending'],
        },
      },
      {
        $set: {
          status: 'processing',
          claimId: localClaimId,
          claimedAt,
          statusChangedAt: claimedAt,
          updatedAt: claimedAt,
        },
      },
      { returnDocument: 'after' }
    );
    const claimed =
      claimRes && Object.prototype.hasOwnProperty.call(claimRes, 'value')
        ? claimRes.value
        : claimRes;
    if (!claimed) {
      logger?.warn?.(
        { eventObjectId: event._id, eventId: event.eventId },
        'Event already claimed or delivered; aborting downstream fetch'
      );
      return { status: 0, aborted: true };
    }
  }

  // 2. Dispatch with pinned undici Agent and undici fetch (Node 20+ compatible dispatcher)
  const agent = new Agent({
    connect: {
      lookup: pinnedLookup,
    },
  });

  const chosenFetch = fetchImpl || undiciFetch;
  const rawJsonBody = JSON.stringify(event.payload);
  const eventIdHeader = String(event.eventId ?? '');
  const headers = {
    'content-type': 'application/json',
    'x-hookmend-event-id': eventIdHeader,
    'x-hookmend-event-type': event.eventType,
    'x-hookmend-attempt': String(attempt),
  };

  let signingSecret;
  if (source?.outgoingSecretEnc) {
    const secretsKey = config.OUTGOING_SECRETS_KEY ?? process.env.OUTGOING_SECRETS_KEY;
    try {
      signingSecret = decryptOutgoingSecret(source.outgoingSecretEnc, secretsKey);
    } catch (err) {
      const msg = err?.message?.includes('OUTGOING_SECRETS_KEY')
        ? 'Failed to decrypt outgoing secret: OUTGOING_SECRETS_KEY is missing or invalid'
        : 'Failed to decrypt outgoing secret';
      const decryptErr = new Error(msg);
      decryptErr.code = 'OUTGOING_SECRET_DECRYPT_FAILED';
      decryptErr.retryable = false;
      throw decryptErr;
    }
  } else {
    signingSecret = config.OUTGOING_SIGNING_SECRET ?? process.env.OUTGOING_SIGNING_SECRET;
  }
  if (signingSecret) {
    const timestamp = String(now());
    headers['x-hookmend-timestamp'] = timestamp;
    headers['x-hookmend-signature'] = signOutgoingHmac(
      signingSecret,
      timestamp,
      eventIdHeader,
      rawJsonBody
    );
  }

  let res;
  try {
    res = await chosenFetch(source.downstreamUrl, {
      method: 'POST',
      headers,
      body: rawJsonBody,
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
  } finally {
    await res?.body?.cancel?.().catch(() => {});
    await agent.close().catch(() => {});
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
