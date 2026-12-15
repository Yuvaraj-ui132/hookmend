#!/usr/bin/env node
/**
 * receiver.js — Lightweight HTTP webhook receiver for testing delivery.
 *
 * Exposes:
 *   POST /receive  — Main webhook destination
 *   GET  /__stats  — Request counts per x-hookmend-event-id
 *   POST /__mode   — Change behavior: "ok" | "fail503" | "fail400" | "timeout" | "slow"
 *
 * D50: "slow" mode accepts delayMs parameter:
 *   POST /__mode { mode: "slow", delayMs: 3000 }
 * Requests are held for delayMs before responding, simulating a slow downstream.
 * The delay can also be set programmatically via setMode('slow', delayMs).
 */

import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { signOutgoingHmac } from '@hookmend/common';

export function startReceiver({ port = 4001, signingSecret } = {}) {
  let mode = 'ok';
  let slowDelayMs = 0;
  const stats = {};
  let totalRequests = 0;

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

    if (req.method === 'GET' && url.pathname === '/__stats') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ stats, totalRequests, mode }));
    }

    if (req.method === 'POST' && url.pathname === '/__mode') {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        try {
          const json = JSON.parse(body || '{}');
          if (json.mode) mode = json.mode;
          // D50: accept delayMs for slow mode
          if (json.mode === 'slow' && typeof json.delayMs === 'number') {
            slowDelayMs = json.delayMs;
          }
        } catch {
          // ignore
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ mode, slowDelayMs }));
      });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/receive') {
      const eventId = req.headers['x-hookmend-event-id'] || 'unknown';

      // Read raw stream bytes so optional outgoing HMAC verification hashes exact wire body
      const chunks = [];
      req.on('data', (chunk) => {
        chunks.push(chunk);
      });
      req.on('end', () => {
        const activeSecret = signingSecret ?? process.env.OUTGOING_SIGNING_SECRET;
        if (activeSecret) {
          const tsHeader = req.headers['x-hookmend-timestamp'];
          const evIdHeader = req.headers['x-hookmend-event-id'];
          const sigHeader = req.headers['x-hookmend-signature'];
          if (
            typeof tsHeader !== 'string' ||
            !tsHeader ||
            typeof evIdHeader !== 'string' ||
            !evIdHeader ||
            typeof sigHeader !== 'string' ||
            !sigHeader
          ) {
            res.writeHead(401, { 'content-type': 'application/json' });
            return res.end(JSON.stringify({ error: 'SIGNATURE_INVALID' }));
          }

          const rawBody = Buffer.concat(chunks).toString('utf8');
          const expected = signOutgoingHmac(activeSecret, tsHeader, evIdHeader, rawBody);
          const actualBuf = Buffer.from(sigHeader);
          const expectedBuf = Buffer.from(expected);
          if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
            res.writeHead(401, { 'content-type': 'application/json' });
            return res.end(JSON.stringify({ error: 'SIGNATURE_INVALID' }));
          }
        }

        stats[eventId] = (stats[eventId] || 0) + 1;
        totalRequests++;
        if (mode === 'fail503') {
          res.writeHead(503, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ error: 'Service Unavailable' }));
        }

        if (mode === 'fail400') {
          res.writeHead(400, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ error: 'Bad Request' }));
        }

        if (mode === 'timeout') {
          // Hold request open longer than client timeout
          setTimeout(() => {
            if (!res.writableEnded) {
              res.writeHead(504, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ error: 'Gateway Timeout' }));
            }
          }, 30000);
          return;
        }

        // D50: slow mode — respond after delayMs
        if (mode === 'slow') {
          const delay = slowDelayMs > 0 ? slowDelayMs : 0;
          setTimeout(() => {
            if (!res.writableEnded) {
              res.writeHead(200, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ ok: true, eventId, slow: true }));
            }
          }, delay);
          return;
        }

        // Default: ok (200)
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, eventId }));
      });
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not Found' }));
  });

  return new Promise((resolve) => {
    server.listen(port, () => {
      const resolvedPort = server.address().port;
      resolve({
        server,
        port: resolvedPort,
        getStats: () => ({ stats: { ...stats }, totalRequests }),
        /**
         * Set receiver mode.
         * @param {string} m - 'ok' | 'fail503' | 'fail400' | 'timeout' | 'slow'
         * @param {number} [delayMs] - Only for 'slow' mode; delay in milliseconds
         */
        setMode: (m, delayMs) => {
          mode = m;
          if (m === 'slow' && typeof delayMs === 'number') {
            slowDelayMs = delayMs;
          }
        },
        clear: () => {
          for (const k of Object.keys(stats)) delete stats[k];
          totalRequests = 0;
          mode = 'ok';
          slowDelayMs = 0;
        },
        close: () => new Promise((cb) => server.close(cb)),
      });
    });
  });
}

if (process.argv[1] && process.argv[1].endsWith('receiver.js')) {
  const port = parseInt(process.env.PORT || '4001', 10);
  startReceiver({ port }).then(() => {
    console.log(`[receiver] Listening on port ${port}`);
  });
}
