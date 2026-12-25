import http from 'node:http';
import crypto from 'node:crypto';
import { describe, it, expect, vi } from 'vitest';
import {
  computeBackoff,
  classifyDeliveryResponse,
  deliverEvent,
} from '../src/delivery.js';
import { encryptOutgoingSecret, generateOutgoingSecret } from '@hookmend/common';

describe('computeBackoff', () => {
  it('computes exponential backoff min(2^attemptsMade * baseMs, maxMs)', () => {
    const base = 1000;
    const max = 30000;

    expect(computeBackoff(0, base, max)).toBe(1000); // 2^0 * 1000 = 1000
    expect(computeBackoff(1, base, max)).toBe(2000); // 2^1 * 1000 = 2000
    expect(computeBackoff(2, base, max)).toBe(4000); // 2^2 * 1000 = 4000
    expect(computeBackoff(5, base, max)).toBe(30000); // 32 * 1000 capped at 30000
  });
});

describe('classifyDeliveryResponse', () => {
  it('classifies 2xx as delivered', () => {
    expect(classifyDeliveryResponse(200)).toEqual({ delivered: true, retryable: false });
    expect(classifyDeliveryResponse(201)).toEqual({ delivered: true, retryable: false });
    expect(classifyDeliveryResponse(204)).toEqual({ delivered: true, retryable: false });
  });

  it('classifies 5xx, 408, 429 as retryable', () => {
    expect(classifyDeliveryResponse(500)).toEqual({ delivered: false, retryable: true });
    expect(classifyDeliveryResponse(502)).toEqual({ delivered: false, retryable: true });
    expect(classifyDeliveryResponse(503)).toEqual({ delivered: false, retryable: true });
    expect(classifyDeliveryResponse(408)).toEqual({ delivered: false, retryable: true });
    expect(classifyDeliveryResponse(429)).toEqual({ delivered: false, retryable: true });
  });

  it('classifies status 0, missing status, and network errors as retryable', () => {
    expect(classifyDeliveryResponse(0)).toEqual({ delivered: false, retryable: true });
    expect(classifyDeliveryResponse()).toEqual({ delivered: false, retryable: true });
    expect(classifyDeliveryResponse(0, { networkError: true })).toEqual({ delivered: false, retryable: true });
    expect(classifyDeliveryResponse(undefined, { networkError: true })).toEqual({ delivered: false, retryable: true });
  });

  it('classifies client errors other than 408 and 429 as non-retryable', () => {
    expect(classifyDeliveryResponse(400)).toEqual({ delivered: false, retryable: false });
    expect(classifyDeliveryResponse(401)).toEqual({ delivered: false, retryable: false });
    expect(classifyDeliveryResponse(404)).toEqual({ delivered: false, retryable: false });
    expect(classifyDeliveryResponse(422)).toEqual({ delivered: false, retryable: false });
  });
});

describe('deliverEvent', () => {
  it('delivers event payload to downstreamUrl with proper headers', async () => {
    const fakeFetch = vi.fn().mockResolvedValue({
      status: 200,
    });

    const event = {
      eventId: 'evt_123',
      eventType: 'payment.created',
      payload: { amount: 1000 },
    };
    const source = {
      downstreamUrl: 'http://downstream.test/webhook',
    };

    const result = await deliverEvent({
      event,
      source,
      attempt: 1,
      fetch: fakeFetch,
      timeoutMs: 5000,
    });

    expect(result.status).toBe(200);
    expect(fakeFetch).toHaveBeenCalledWith(
      'http://downstream.test/webhook',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          'content-type': 'application/json',
          'x-hookmend-event-id': 'evt_123',
          'x-hookmend-event-type': 'payment.created',
          'x-hookmend-attempt': '1',
        }),
        body: JSON.stringify({ amount: 1000 }),
      })
    );
  });

  it('handles fetch network timeout as retryable error', async () => {
    const fakeFetch = vi.fn().mockRejectedValue(new Error('fetch timeout'));

    const event = { eventId: 'evt_123', eventType: 'payment.created', payload: {} };
    const source = { downstreamUrl: 'http://downstream.test/webhook' };

    await expect(
      deliverEvent({
        event,
        source,
        attempt: 1,
        fetch: fakeFetch,
        timeoutMs: 5000,
      })
    ).rejects.toThrow();
  });

  it('handles thrown TypeError("fetch failed") with a cause code', async () => {
    const err = new TypeError('fetch failed');
    err.cause = { code: 'ECONNREFUSED' };
    const fakeFetch = vi.fn().mockRejectedValue(err);

    const event = { eventId: 'evt_conn_err', eventType: 'payment.created', payload: {} };
    const source = { downstreamUrl: 'http://downstream.test/webhook' };

    let caught;
    try {
      await deliverEvent({
        event,
        source,
        attempt: 1,
        fetch: fakeFetch,
        timeoutMs: 5000,
      });
    } catch (e) {
      caught = e;
    }

    expect(caught).toBeDefined();
    expect(caught.message).toBe('fetch failed');
    expect(caught.cause?.code).toBe('ECONNREFUSED');
    expect(classifyDeliveryResponse(0, { networkError: Boolean(caught) })).toEqual({
      delivered: false,
      retryable: true,
    });
  });

  describe('DNS pinning and SSRF mitigations', () => {
    const event = { eventId: 'evt_ssrf_1', eventType: 'payment.created', payload: { test: true } };

    it('fails with non-retryable DOWNSTREAM_BLOCKED when lookup resolves to blocked address in production', async () => {
      const source = { downstreamUrl: 'http://webhook.internal.example/hook' };
      const fakeLookup = (hostname, opts, cb) => {
        cb(null, [{ address: '10.0.0.1', family: 4 }]);
      };

      let caught;
      try {
        await deliverEvent({
          event,
          source,
          attempt: 1,
          lookup: fakeLookup,
          config: { NODE_ENV: 'production', ALLOW_PRIVATE_DOWNSTREAM: false },
        });
      } catch (e) {
        caught = e;
      }

      expect(caught).toBeDefined();
      expect(caught.code).toBe('DOWNSTREAM_BLOCKED');
      expect(caught.retryable).toBe(false);
      expect(caught.message).not.toContain('http://');
      expect(caught.message).not.toContain('10.0.0.1');

      const classified = classifyDeliveryResponse(0, { error: caught, networkError: false });
      expect(classified).toEqual({ delivered: false, retryable: false });
    });

    it('does not reach private IP when lookup returns public address then private address on second call', async () => {
      const source = { downstreamUrl: 'http://rebind.example.com/hook' };
      let callCount = 0;
      const fakeLookup = (hostname, opts, cb) => {
        callCount++;
        if (callCount === 1) {
          cb(null, [{ address: '93.184.216.34', family: 4 }]);
        } else {
          cb(null, [{ address: '127.0.0.1', family: 4 }]);
        }
      };

      const fakeFetch = vi.fn().mockResolvedValue({ status: 200 });

      const res = await deliverEvent({
        event,
        source,
        attempt: 1,
        fetch: fakeFetch,
        lookup: fakeLookup,
        config: { NODE_ENV: 'production', ALLOW_PRIVATE_DOWNSTREAM: false },
      });

      expect(res.status).toBe(200);
    });

    it('does not follow 3xx redirects and treats them as non-retryable DOWNSTREAM_REDIRECT', async () => {
      const source = { downstreamUrl: 'http://example.com/redirect' };
      const fakeFetch = vi.fn().mockResolvedValue({
        status: 302,
        headers: new Headers({ location: 'http://169.254.169.254/latest/meta-data/' }),
      });

      let caught;
      try {
        await deliverEvent({
          event,
          source,
          attempt: 1,
          fetch: fakeFetch,
          config: { NODE_ENV: 'production' },
        });
      } catch (e) {
        caught = e;
      }

      expect(caught).toBeDefined();
      expect(caught.code).toBe('DOWNSTREAM_REDIRECT');
      expect(caught.retryable).toBe(false);
      expect(caught.message).not.toContain('169.254.169.254');
      expect(fakeFetch).toHaveBeenCalledTimes(1);

      const classified = classifyDeliveryResponse(302, { error: caught });
      expect(classified).toEqual({ delivered: false, retryable: false });
    });

    it('keeps DNS resolution failure retryable (network error)', async () => {
      const source = { downstreamUrl: 'http://nonexistent.domain.example/hook' };
      const dnsErr = new Error('getaddrinfo ENOTFOUND nonexistent.domain.example');
      dnsErr.code = 'ENOTFOUND';
      const fakeLookup = (hostname, opts, cb) => {
        cb(dnsErr);
      };

      let caught;
      try {
        await deliverEvent({
          event,
          source,
          attempt: 1,
          lookup: fakeLookup,
          config: { NODE_ENV: 'production' },
        });
      } catch (e) {
        caught = e;
      }

      expect(caught).toBeDefined();
      expect(caught.code).toBe('ENOTFOUND');
      const classified = classifyDeliveryResponse(0, { networkError: true, error: caught });
      expect(classified).toEqual({ delivered: false, retryable: true });
    });

    it('allows loopback in non-production or with ALLOW_PRIVATE_DOWNSTREAM=true', async () => {
      const source = { downstreamUrl: 'http://127.0.0.1:4001/receive' };
      const fakeFetch = vi.fn().mockResolvedValue({ status: 200 });
      const fakeLookup = (hostname, opts, cb) => {
        cb(null, [{ address: '127.0.0.1', family: 4 }]);
      };

      const resDev = await deliverEvent({
        event,
        source,
        attempt: 1,
        fetch: fakeFetch,
        lookup: fakeLookup,
        config: { NODE_ENV: 'development', ALLOW_PRIVATE_DOWNSTREAM: false },
      });
      expect(resDev.status).toBe(200);

      const resProdAllowed = await deliverEvent({
        event,
        source,
        attempt: 1,
        fetch: fakeFetch,
        lookup: fakeLookup,
        config: { NODE_ENV: 'production', ALLOW_PRIVATE_DOWNSTREAM: true },
      });
      expect(resProdAllowed.status).toBe(200);
    });

    it('delivers via default fetch and pinned agent to a real local HTTP server without fetch mock', async () => {
      const server = http.createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

      try {
        const { port } = server.address();
        const res = await deliverEvent({
          event,
          source: { downstreamUrl: `http://127.0.0.1:${port}/hook` },
          attempt: 1,
          config: { NODE_ENV: 'development', ALLOW_PRIVATE_DOWNSTREAM: false },
        });
        expect(res.status).toBe(200);
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    });

    it('resolves DNS strictly once during real HTTP delivery so a second rebind answer is never used', async () => {
      let receivedCount = 0;
      const server = http.createServer((req, res) => {
        receivedCount++;
        res.writeHead(204);
        res.end();
      });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

      try {
        const { port } = server.address();
        let lookupCalls = 0;
        const rebindLookup = (hostname, opts, cb) => {
          lookupCalls++;
          if (lookupCalls === 1) {
            return cb(null, [{ address: '127.0.0.1', family: 4 }]);
          }
          return cb(null, [{ address: '10.0.0.1', family: 4 }]);
        };

        const res = await deliverEvent({
          event,
          source: { downstreamUrl: `http://rebind.test.invalid:${port}/hook` },
          attempt: 1,
          lookup: rebindLookup,
          config: { NODE_ENV: 'production', ALLOW_PRIVATE_DOWNSTREAM: true },
        });

        expect(res.status).toBe(204);
        expect(lookupCalls).toBe(1);
        expect(receivedCount).toBe(1);
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    });

    it('blocks 3xx redirects from a real HTTP server without contacting Location target', async () => {
      let trapHits = 0;
      const trapServer = http.createServer((req, res) => {
        trapHits++;
        res.writeHead(200);
        res.end();
      });
      await new Promise((resolve) => trapServer.listen(0, '127.0.0.1', resolve));

      const redirectServer = http.createServer((req, res) => {
        const { port: trapPort } = trapServer.address();
        res.writeHead(302, { Location: `http://127.0.0.1:${trapPort}/secret` });
        res.end();
      });
      await new Promise((resolve) => redirectServer.listen(0, '127.0.0.1', resolve));

      try {
        const { port } = redirectServer.address();
        let caught;
        try {
          await deliverEvent({
            event,
            source: { downstreamUrl: `http://127.0.0.1:${port}/start` },
            attempt: 1,
            config: { NODE_ENV: 'development', ALLOW_PRIVATE_DOWNSTREAM: false },
          });
        } catch (err) {
          caught = err;
        }

        expect(caught).toBeDefined();
        expect(caught.code).toBe('DOWNSTREAM_REDIRECT');
        expect(caught.retryable).toBe(false);
        expect(trapHits).toBe(0);
      } finally {
        await Promise.all([
          new Promise((resolve) => redirectServer.close(resolve)),
          new Promise((resolve) => trapServer.close(resolve)),
        ]);
      }
    });
  });

  describe('Outgoing webhook HMAC signing', () => {
    const event = { eventId: 'evt_sig_1', eventType: 'payment.created', payload: { orderId: 'ord-1', amount: 500 } };
    const source = { downstreamUrl: 'http://downstream.test/webhook' };

    it('omits signature and timestamp headers when OUTGOING_SIGNING_SECRET is empty or unset', async () => {
      const fakeFetch = vi.fn().mockResolvedValue({ status: 200 });
      await deliverEvent({
        event,
        source,
        attempt: 1,
        fetch: fakeFetch,
        config: { OUTGOING_SIGNING_SECRET: '' },
      });

      const sentHeaders = fakeFetch.mock.calls[0][1].headers;
      expect(sentHeaders['x-hookmend-signature']).toBeUndefined();
      expect(sentHeaders['x-hookmend-timestamp']).toBeUndefined();
    });

    it('attaches x-hookmend-timestamp and valid sha256 x-hookmend-signature covering x-hookmend-event-id when OUTGOING_SIGNING_SECRET is configured', async () => {
      const fakeFetch = vi.fn().mockResolvedValue({ status: 200 });
      const secret = 'super-secret-outgoing-key';
      const fixedNow = 1796130000123;

      await deliverEvent({
        event,
        source,
        attempt: 2,
        fetch: fakeFetch,
        config: { OUTGOING_SIGNING_SECRET: secret },
        now: () => fixedNow,
      });

      const [, fetchOpts] = fakeFetch.mock.calls[0];
      const expectedBody = JSON.stringify(event.payload);
      const expectedDigest = crypto
        .createHmac('sha256', secret)
        .update(`${fixedNow}.${event.eventId}.${expectedBody}`)
        .digest('hex');

      expect(fetchOpts.body).toBe(expectedBody);
      expect(fetchOpts.headers['x-hookmend-event-id']).toBe(event.eventId);
      expect(fetchOpts.headers['x-hookmend-timestamp']).toBe(String(fixedNow));
      expect(fetchOpts.headers['x-hookmend-signature']).toBe(`sha256=${expectedDigest}`);
    });

    it('signs with per-source secret so source A cannot be verified with source B or global secret, while sources without one still use global', async () => {
      const key = crypto.randomBytes(32).toString('base64');
      const globalSecret = 'global-fallback-secret-value';
      const secretA = generateOutgoingSecret();
      const secretB = generateOutgoingSecret();
      const fixedNow = 1796130000456;

      const sourceA = {
        downstreamUrl: 'http://downstream-a.test/webhook',
        outgoingSecretEnc: encryptOutgoingSecret(secretA, key),
      };
      const sourceLegacy = {
        downstreamUrl: 'http://downstream-legacy.test/webhook',
      };

      const fakeFetch = vi.fn().mockResolvedValue({ status: 200 });

      await deliverEvent({
        event,
        source: sourceA,
        fetch: fakeFetch,
        config: { OUTGOING_SIGNING_SECRET: globalSecret, OUTGOING_SECRETS_KEY: key },
        now: () => fixedNow,
      });

      const [, optsA] = fakeFetch.mock.calls[0];
      const signWith = (sec) =>
        'sha256=' +
        crypto
          .createHmac('sha256', sec)
          .update(`${fixedNow}.${event.eventId}.${optsA.body}`)
          .digest('hex');

      expect(optsA.headers['x-hookmend-signature']).toBe(signWith(secretA));
      expect(optsA.headers['x-hookmend-signature']).not.toBe(signWith(secretB));
      expect(optsA.headers['x-hookmend-signature']).not.toBe(signWith(globalSecret));

      await deliverEvent({
        event,
        source: sourceLegacy,
        fetch: fakeFetch,
        config: { OUTGOING_SIGNING_SECRET: globalSecret, OUTGOING_SECRETS_KEY: key },
        now: () => fixedNow,
      });
      const [, optsLegacy] = fakeFetch.mock.calls[1];
      expect(optsLegacy.headers['x-hookmend-signature']).toBe(signWith(globalSecret));
    });

    it('fails closed without falling back to global secret if OUTGOING_SECRETS_KEY is missing or wrong', async () => {
      const key = crypto.randomBytes(32).toString('base64');
      const wrongKey = crypto.randomBytes(32).toString('base64');
      const sourceA = {
        downstreamUrl: 'http://downstream-a.test/webhook',
        outgoingSecretEnc: encryptOutgoingSecret(generateOutgoingSecret(), key),
      };
      const fakeFetch = vi.fn().mockResolvedValue({ status: 200 });

      await expect(
        deliverEvent({
          event,
          source: sourceA,
          fetch: fakeFetch,
          config: { OUTGOING_SIGNING_SECRET: 'global-secret', OUTGOING_SECRETS_KEY: '' },
        })
      ).rejects.toThrow('OUTGOING_SECRETS_KEY');

      await expect(
        deliverEvent({
          event,
          source: sourceA,
          fetch: fakeFetch,
          config: { OUTGOING_SIGNING_SECRET: 'global-secret', OUTGOING_SECRETS_KEY: wrongKey },
        })
      ).rejects.toThrow('Failed to decrypt outgoing secret');

      expect(fakeFetch).not.toHaveBeenCalled();
    });

    it('tags decrypt failures with non-retryable OUTGOING_SECRET_DECRYPT_FAILED code and no secret echo', async () => {
      const key = crypto.randomBytes(32).toString('base64');
      const wrongKey = crypto.randomBytes(32).toString('base64');
      const plaintext = generateOutgoingSecret();
      const enc = encryptOutgoingSecret(plaintext, key);
      const sourceA = {
        downstreamUrl: 'http://downstream-a.test/webhook',
        outgoingSecretEnc: enc,
      };
      const fakeFetch = vi.fn().mockResolvedValue({ status: 200 });

      let caught;
      try {
        await deliverEvent({
          event,
          source: sourceA,
          fetch: fakeFetch,
          config: { OUTGOING_SIGNING_SECRET: 'global-secret', OUTGOING_SECRETS_KEY: wrongKey },
        });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeDefined();
      expect(caught.code).toBe('OUTGOING_SECRET_DECRYPT_FAILED');
      expect(caught.retryable).toBe(false);
      expect(caught.message).not.toContain(wrongKey);
      expect(caught.message).not.toContain(plaintext);
      expect(caught.message).not.toContain(enc.ct);
      expect(classifyDeliveryResponse(0, { networkError: true, error: caught })).toEqual({
        delivered: false,
        retryable: false,
      });
      expect(fakeFetch).not.toHaveBeenCalled();
    });
  });

  describe('Commit 1 security exploit & atomic claim guards', () => {
    const event = { _id: 'evt_obj_1', eventId: 'evt_sec_1', eventType: 'payment.created', payload: { test: true } };

    it('blocks IPv4-mapped IPv6 IMDS URL http://[::ffff:169.254.169.254]/latest/meta-data/ and CGNAT http://100.64.0.1/', async () => {
      const fakeFetch = vi.fn().mockResolvedValue({ status: 200 });

      await expect(
        deliverEvent({
          event,
          source: { downstreamUrl: 'http://[::ffff:169.254.169.254]/latest/meta-data/' },
          fetch: fakeFetch,
          config: { NODE_ENV: 'production', ALLOW_PRIVATE_DOWNSTREAM: true },
        })
      ).rejects.toMatchObject({ code: 'DOWNSTREAM_BLOCKED', retryable: false });

      await expect(
        deliverEvent({
          event,
          source: { downstreamUrl: 'http://100.64.0.1/' },
          fetch: fakeFetch,
          config: { NODE_ENV: 'development', ALLOW_PRIVATE_DOWNSTREAM: true },
        })
      ).rejects.toMatchObject({ code: 'DOWNSTREAM_BLOCKED', retryable: false });

      expect(fakeFetch).not.toHaveBeenCalled();
    });

    it('blocks DNS lookup pinning responses resolving to hex-mapped IMDS ::ffff:a9fe:a9fe or CGNAT 100.64.0.1', async () => {
      const fakeFetch = vi.fn().mockResolvedValue({ status: 200 });

      for (const blockedIp of ['::ffff:169.254.169.254', '::ffff:a9fe:a9fe', '100.64.0.1']) {
        const fakeLookup = (_hostname, _opts, cb) => {
          cb(null, [{ address: blockedIp, family: blockedIp.includes(':') ? 6 : 4 }]);
        };

        await expect(
          deliverEvent({
            event,
            source: { downstreamUrl: 'http://evil-rebind.example.com/hook' },
            fetch: fakeFetch,
            lookup: fakeLookup,
            config: { NODE_ENV: 'production' },
          })
        ).rejects.toMatchObject({ code: 'DOWNSTREAM_BLOCKED', retryable: false });
      }

      expect(fakeFetch).not.toHaveBeenCalled();
    });

    it('aborts downstream fetch when atomic db claim returns null in deliverEvent', async () => {
      const fakeFetch = vi.fn().mockResolvedValue({ status: 200 });
      const fakeLogger = { warn: vi.fn() };
      const fakeDb = {
        collection: () => ({
          findOneAndUpdate: vi.fn().mockResolvedValue(null),
        }),
      };

      const res = await deliverEvent({
        event,
        source: { downstreamUrl: 'http://downstream.test/webhook' },
        fetch: fakeFetch,
        db: fakeDb,
        logger: fakeLogger,
      });

      expect(res).toEqual({ status: 0, aborted: true });
      expect(fakeFetch).not.toHaveBeenCalled();
      expect(fakeLogger.warn).toHaveBeenCalled();
    });

    it('treats unset or misspelled NODE_ENV as production when checking downstream SSRF', async () => {
      const fakeFetch = vi.fn().mockResolvedValue({ status: 200 });
      const prevEnv = process.env.NODE_ENV;

      try {
        delete process.env.NODE_ENV;
        await expect(
          deliverEvent({
            event,
            source: { downstreamUrl: 'http://127.0.0.1/hook' },
            fetch: fakeFetch,
            config: { ALLOW_PRIVATE_DOWNSTREAM: false },
          })
        ).rejects.toMatchObject({ code: 'DOWNSTREAM_BLOCKED', retryable: false });

        process.env.NODE_ENV = 'test';
        await expect(
          deliverEvent({
            event,
            source: { downstreamUrl: 'http://127.0.0.1/hook' },
            fetch: fakeFetch,
            config: { NODE_ENV: 'staging', ALLOW_PRIVATE_DOWNSTREAM: false },
          })
        ).rejects.toMatchObject({ code: 'DOWNSTREAM_BLOCKED', retryable: false });
      } finally {
        if (prevEnv !== undefined) process.env.NODE_ENV = prevEnv;
        else delete process.env.NODE_ENV;
      }

      expect(fakeFetch).not.toHaveBeenCalled();
    });

    it('rejects hostnames resolving to NAT64, 6to4, IPv4-translated, Teredo, or special private ranges at delivery', async () => {
      const fakeFetch = vi.fn().mockResolvedValue({ status: 200 });

      for (const blockedIp of [
        '64:ff9b::a9fe:a9fe',
        '64:ff9b::7f00:1',
        '2002:7f00:1::',
        '::ffff:0:a9fe:a9fe',
        '198.18.0.1',
        '192.0.0.1',
        '64:ff9b:1::1',
        'fec0::1',
        '2001::1',
      ]) {
        const fakeLookup = (_hostname, _opts, cb) => {
          cb(null, [{ address: blockedIp, family: blockedIp.includes(':') ? 6 : 4 }]);
        };

        await expect(
          deliverEvent({
            event,
            source: { downstreamUrl: 'https://hooks.example.com/receive' },
            fetch: fakeFetch,
            lookup: fakeLookup,
            config: { NODE_ENV: 'production' },
          })
        ).rejects.toMatchObject({ code: 'DOWNSTREAM_BLOCKED', retryable: false });
      }

      expect(fakeFetch).not.toHaveBeenCalled();
    });

    it('allows hostnames resolving to NAT64 or 6to4 public IPv4 such as 8.8.8.8 at delivery', async () => {
      const fakeFetch = vi.fn().mockResolvedValue({ status: 200 });

      for (const publicIp of ['64:ff9b::808:808', '2002:0808:0808::']) {
        const fakeLookup = (_hostname, _opts, cb) => {
          cb(null, [{ address: publicIp, family: 6 }]);
        };

        const res = await deliverEvent({
          event,
          source: { downstreamUrl: 'https://hooks.example.com/receive' },
          fetch: fakeFetch,
          lookup: fakeLookup,
          config: { NODE_ENV: 'production' },
        });
        expect(res.status).toBe(200);
      }

      expect(fakeFetch).toHaveBeenCalledTimes(2);
    });
  });
});
