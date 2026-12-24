/**
 * routes/health.js — GET /health
 *
 * Returns: { status, uptime, mongo, redis, version, timestamp, sse, sseClients }
 * D37: adds sse status from watcher.
 */

import { Router } from 'express';

export function createHealthRouter({ db, queue, config, watcher = null, sseClientCount = () => 0 }) {
  const router = Router();
  const parsedTtl = parseInt(config?.HEALTH_CACHE_MS ?? '2000', 10);
  const cacheTtlMs = Number.isInteger(parsedTtl) && parsedTtl >= 0 ? parsedTtl : 2000;
  let cachedHealth = null;
  let cachedAt = 0;

  router.get('/health', async (req, res) => {
    const now = Date.now();
    if (cacheTtlMs > 0 && cachedHealth && (now - cachedAt) < cacheTtlMs) {
      return res.json(cachedHealth);
    }

    let mongoStatus = 'disconnected';
    try {
      await db.command({ ping: 1 });
      mongoStatus = 'connected';
    } catch {
      mongoStatus = 'disconnected';
    }

    let redisStatus = 'disconnected';
    if (queue && typeof queue.ping === 'function') {
      const ok = await queue.ping(1500);
      redisStatus = ok ? 'connected' : 'disconnected';
    } else {
      redisStatus = 'not_configured';
    }

    // SSE watcher status (D37)
    let sseStatus = 'unavailable';
    if (watcher) {
      sseStatus = watcher.getStatus ? watcher.getStatus() : watcher.status || 'unavailable';
    }

    const isOk =
      mongoStatus === 'connected' &&
      (redisStatus === 'connected' || redisStatus === 'not_configured');
    const status = isOk ? 'ok' : 'degraded';

    const payload = {
      status,
      uptime: Math.floor(process.uptime()),
      mongo: mongoStatus,
      redis: redisStatus,
      sse: sseStatus,
      sseClients: typeof sseClientCount === 'function' ? sseClientCount() : 0,
      version: config.VERSION || '2.0.0',
      timestamp: new Date().toISOString(),
    };

    cachedHealth = payload;
    cachedAt = now;

    res.json(payload);
  });

  return router;
}
