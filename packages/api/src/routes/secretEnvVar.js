/**
 * routes/secretEnvVar.js — Shared validation for source secretEnvVar / previousSecretEnvVar (D60).
 *
 * Rejects reserved platform environment variables (derived programmatically from
 * config.js, worker/src/main.js, and .env.example) and enforces a trailing `_SECRET`
 * suffix. Applies on create, update, and rotation only — existing stored legacy
 * names continue to work at ingest time.
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppError } from '../middleware/errorHandler.js';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const API_CONFIG_PATH = resolve(THIS_DIR, '../config.js');
const WORKER_MAIN_PATH = resolve(THIS_DIR, '../../../worker/src/main.js');
const ENV_EXAMPLE_PATH = resolve(THIS_DIR, '../../../../.env.example');

export const SECRET_ENV_RE = /^[A-Z][A-Z0-9_]{2,63}$/;

// Seeded webhook source secret names appear in .env.example as examples but are
// legitimate per-source secretEnvVar values rather than platform configuration.
const ALLOWED_SEEDED_SOURCE_SECRET_VARS = new Set([
  'GITHUB_WEBHOOK_SECRET',
  'SIM_WEBHOOK_SECRET',
]);

function buildReservedEnvVars() {
  const reserved = new Set(['OUTGOING_SIGNING_SECRET', 'OUTGOING_SECRETS_KEY']);

  for (const filePath of [API_CONFIG_PATH, WORKER_MAIN_PATH]) {
    if (!existsSync(filePath)) continue;
    const src = readFileSync(filePath, 'utf8');
    for (const match of src.matchAll(/process\.env\.([A-Z][A-Z0-9_]*)/g)) {
      reserved.add(match[1]);
    }
  }

  if (existsSync(ENV_EXAMPLE_PATH)) {
    const src = readFileSync(ENV_EXAMPLE_PATH, 'utf8');
    for (const line of src.split(/\r?\n/)) {
      const match = line.match(/^(?:#\s*)?([A-Z][A-Z0-9_]{2,})=/);
      if (match) reserved.add(match[1]);
    }
  }

  for (const allowed of ALLOWED_SEEDED_SOURCE_SECRET_VARS) {
    reserved.delete(allowed);
  }

  return reserved;
}

export const RESERVED_ENV_VARS = buildReservedEnvVars();

/**
 * Validates a source secret env-var name without ever echoing the submitted value.
 *
 * @param {unknown} name
 * @param {string} [fieldName='secretEnvVar']
 */
export function assertValidSecretEnvVar(name, fieldName = 'secretEnvVar') {
  if (
    typeof name !== 'string' ||
    !SECRET_ENV_RE.test(name) ||
    !name.endsWith('_SECRET') ||
    RESERVED_ENV_VARS.has(name)
  ) {
    throw new AppError(
      'INVALID_PAYLOAD',
      `${fieldName} must match /^[A-Z][A-Z0-9_]{2,63}$/, end with _SECRET, and must not be a reserved platform environment variable`,
      400
    );
  }
}
