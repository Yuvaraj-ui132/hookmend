/**
 * middleware/rateLimit.js — Shared Express rate-limit factory returning flat error JSON.
 */

import { rateLimit } from 'express-rate-limit';

/**
 * Creates an express-rate-limit middleware with standard headers and flat RATE_LIMITED JSON errors.
 *
 * @param {object} options
 * @param {number} [options.windowMs=60000]
 * @param {number} [options.max=100]
 * @param {(req: import('express').Request) => string} [options.keyGenerator]
 * @param {(req: import('express').Request) => boolean} [options.skip]
 * @returns {import('express').RequestHandler}
 */
export function createRateLimiter({ windowMs = 60000, max = 100, keyGenerator, skip } = {}) {
  return rateLimit({
    windowMs,
    max,
    keyGenerator,
    skip,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (req, res) => {
      res.status(429).json({
        error: 'RATE_LIMITED',
        message: 'Too many requests',
        requestId: req.requestId,
      });
    },
  });
}
