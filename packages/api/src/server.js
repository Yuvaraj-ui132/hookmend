/**
 * server.js — createApp factory.
 *
 * Does NOT listen. main.js calls app.listen().
 * Receives db, queue, config, watcher as injected dependencies.
 */

import express from 'express';
import { requestIdMiddleware } from './middleware/requestId.js';
import { errorHandler } from './middleware/errorHandler.js';
import { createCorsMiddleware } from './middleware/cors.js';
import { createRateLimiter, normalizeIpKey } from './middleware/rateLimit.js';
import { secureHeaders } from './middleware/secureHeaders.js';
import { createHealthRouter } from './routes/health.js';
import { createIngestRouter } from './routes/ingest.js';
import { createAdminRouter } from './routes/admin.js';
import { createSseRouter } from './routes/sse.js';

/**
 * @param {{ db: import('mongodb').Db, queue: object, config: object, watcher?: object }} deps
 * @returns {import('express').Application}
 */
export function createApp({ db, queue, config, watcher = null }) {
  const app = express();

  app.disable('x-powered-by');

  // Trust proxy hops explicitly configured (0 disables proxy header trust so X-Forwarded-For cannot be spoofed)
  const trustProxyHops =
    Number.isInteger(config?.TRUST_PROXY_HOPS) && config.TRUST_PROXY_HOPS >= 0
      ? config.TRUST_PROXY_HOPS
      : 0;
  app.set('trust proxy', trustProxyHops === 0 ? false : trustProxyHops);

  // Request ID & secure headers globally across /health, /ingest, and /api/*
  app.use(requestIdMiddleware);
  app.use(secureHeaders);

  // Create SSE router (before admin so we can pass sseClientCount)
  const { router: sseRouter, getClientCount } = createSseRouter({ watcher, config });

  // CORS — ONLY for /api routes (not /ingest) (D40)
  const corsMiddleware = createCorsMiddleware(config);
  app.use('/api', corsMiddleware);

  // Admin & SSE route rate limit (per IP / IPv6 /64, configurable via ADMIN_RATE_LIMIT_MAX)
  const adminLimiter = createRateLimiter({
    windowMs: config?.ADMIN_RATE_LIMIT_WINDOW_MS ?? 60000,
    max: config?.ADMIN_RATE_LIMIT_MAX ?? 120,
    keyGenerator: (req) => normalizeIpKey(req.ip),
    skip: (req) => req.method === 'OPTIONS',
  });
  app.use('/api', adminLimiter);

  // Routes
  app.use(createHealthRouter({ db, queue, config, watcher, sseClientCount: getClientCount }));
  app.use(createIngestRouter({ db, queue, config }));
  app.use('/api', sseRouter);
  app.use('/api', express.json(), createAdminRouter({
    db,
    queue,
    config,
    sseClientCount: getClientCount,
    watcher,
  }));

  // Central error handler (must be last)
  app.use(errorHandler);

  return app;
}
