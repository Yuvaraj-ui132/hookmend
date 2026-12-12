/**
 * start-cloud.js — Combined single-process entrypoint for cloud free-tier deployment.
 * Runs @hookmend/api and @hookmend/worker inside one Node.js runtime sharing the
 * same MongoClient connection pool, with coordinated graceful shutdown.
 */

import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { logger } from '@hookmend/common';
import { startApiApp } from './packages/api/src/main.js';
import { startWorkerApp } from './packages/worker/src/main.js';

/**
 * Starts API server and BullMQ workers inside a single process.
 *
 * @returns {Promise<{ apiApp: object, workerApp: object, stop: () => Promise<void> }>}
 */
export async function startCloud() {
  const apiApp = await startApiApp();

  let workerApp;
  try {
    workerApp = await startWorkerApp({ db: apiApp.db });
  } catch (err) {
    await apiApp.stop().catch(() => {});
    throw err;
  }

  async function stop() {
    await workerApp.stop();
    await apiApp.stop();
  }

  return { apiApp, workerApp, stop };
}

const isEntryPoint =
  process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntryPoint) {
  startCloud()
    .then(({ stop }) => {
      let shuttingDown = false;
      async function shutdown(signal) {
        if (shuttingDown) return;
        shuttingDown = true;
        logger.info({ signal }, 'Cloud entrypoint graceful shutdown initiated');
        try {
          await stop();
          logger.info('Cloud entrypoint shutdown complete');
          process.exit(0);
        } catch (err) {
          logger.error({ err }, 'Error during cloud shutdown');
          process.exit(1);
        }
      }

      process.on('SIGTERM', () => shutdown('SIGTERM'));
      process.on('SIGINT', () => shutdown('SIGINT'));
    })
    .catch((err) => {
      console.error('Fatal cloud startup error:', err);
      process.exit(1);
    });
}
