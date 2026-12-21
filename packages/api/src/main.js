/**
 * main.js — Entry point. Connects DB, starts server, handles graceful shutdown.
 * Phase 3B: starts SSE change stream watcher (D36).
 */

import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import getConfig from './config.js';
import logger from './logger.js';
import {
  connectDb,
  closeDb,
  createBullQueue,
  createSseWatcher,
  normalizeNodeEnv,
  assertOutgoingSecretsKeyReady,
} from '@hookmend/common';
import { createApp } from './server.js';

/**
 * Starts the API server, SSE watcher, DB connection, and BullMQ producer queue.
 *
 * @param {{ config?: object, db?: import('mongodb').Db, queue?: object }} [overrides]
 * @returns {Promise<{ app: object, server: import('http').Server, db: import('mongodb').Db, queue: object, watcher: object, config: object, stop: () => Promise<void> }>}
 */
export async function startApiApp(overrides = {}) {
  const config = { ...getConfig(), ...overrides.config };
  config.NODE_ENV = normalizeNodeEnv(config.NODE_ENV);
  const ownsDb = !overrides.db;
  const mongoClient = ownsDb
    ? await connectDb(config.MONGODB_URI, { maxPoolSize: config.MONGO_MAX_POOL_SIZE })
    : null;
  const db = overrides.db || mongoClient.db();

  // Fail closed if any stored source uses a per-source outgoing secret without a valid key
  await assertOutgoingSecretsKeyReady(db, config.OUTGOING_SECRETS_KEY);

  const ownsQueue = !overrides.queue;
  const queue = overrides.queue || createBullQueue({
    redisUrl: config.REDIS_URL,
    prefix: config.QUEUE_PREFIX,
    processEventAttempts: config.PROCESS_EVENT_ATTEMPTS,
  });

  // Start SSE change stream watcher (D36)
  const watcher = createSseWatcher({ db, config });
  await watcher.start();

  const app = createApp({ db, queue, config, watcher });

  const server = await new Promise((resolveListen, rejectListen) => {
    const srv = app.listen(config.PORT, () => {
      logger.info({ port: config.PORT, env: config.NODE_ENV }, 'Hookmend API started');
      resolveListen(srv);
    });
    srv.headersTimeout = 15000;
    srv.requestTimeout = 30000;
    srv.once('error', rejectListen);
  });

  async function stop() {
    await new Promise((resolveClose) => server.close(resolveClose));
    await watcher.stop();
    if (ownsQueue) await queue.close();
    if (ownsDb) await closeDb();
    logger.info('Hookmend API stopped');
  }

  return { app, server, db, queue, watcher, config, stop };
}

const isEntryPoint =
  process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntryPoint) {
  startApiApp()
    .then(({ stop }) => {
      let shuttingDown = false;
      async function shutdown(signal) {
        if (shuttingDown) return;
        shuttingDown = true;
        logger.info({ signal }, 'Graceful shutdown initiated');
        await stop();
        logger.info('Shutdown complete');
        process.exit(0);
      }

      process.on('SIGTERM', () => shutdown('SIGTERM'));
      process.on('SIGINT', () => shutdown('SIGINT'));
    })
    .catch((err) => {
      console.error('Fatal startup error:', err);
      process.exit(1);
    });
}
