/**
 * packages/api/test/docsConsistency.test.js
 * Ensures environment variables read by config.js and worker/src/main.js stay in
 * sync with docs/CONFIG.md and .env.example.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

// Seeded webhook source secrets documented in .env.example and docs/CONFIG.md
// (read dynamically via process.env[source.secretEnvVar], not hardcoded in config.js).
const SOURCE_WEBHOOK_SECRET_VARS = new Set([
  'GITHUB_WEBHOOK_SECRET',
  'SIM_WEBHOOK_SECRET',
]);

function extractEnvReads(relPath) {
  const src = readFileSync(resolve(ROOT, relPath), 'utf8');
  return new Set([...src.matchAll(/process\.env\.([A-Z][A-Z0-9_]*)/g)].map((m) => m[1]));
}

function extractDotEnvExampleKeys() {
  const src = readFileSync(resolve(ROOT, '.env.example'), 'utf8');
  const keys = new Set();
  for (const line of src.split(/\r?\n/)) {
    // Include active `KEY=...` and commented optional `# KEY=...` lines
    const m = line.match(/^(?:#\s*)?([A-Z][A-Z0-9_]{2,})=/);
    if (m) keys.add(m[1]);
  }
  return keys;
}

function extractConfigDocKeys() {
  const src = readFileSync(resolve(ROOT, 'docs/CONFIG.md'), 'utf8');
  return new Set([...src.matchAll(/^\|\s*`([A-Z][A-Z0-9_]{2,})`\s*\|/gm)].map((m) => m[1]));
}

describe('Environment variable docs consistency', () => {
  const apiConfigVars = extractEnvReads('packages/api/src/config.js');
  const workerConfigVars = extractEnvReads('packages/worker/src/main.js');
  const knownRuntimeVars = new Set([
    ...apiConfigVars,
    ...workerConfigVars,
    ...SOURCE_WEBHOOK_SECRET_VARS,
  ]);
  const envExampleKeys = extractDotEnvExampleKeys();
  const configDocKeys = extractConfigDocKeys();

  it('documents every variable read in config.js inside docs/CONFIG.md', () => {
    const missing = [...apiConfigVars].filter((k) => !configDocKeys.has(k)).sort();
    expect(missing).toEqual([]);
  });

  it('lists every variable read in config.js inside .env.example', () => {
    const missing = [...apiConfigVars].filter((k) => !envExampleKeys.has(k)).sort();
    expect(missing).toEqual([]);
  });

  it('does not list unknown variables in docs/CONFIG.md that config.js/worker never read', () => {
    const unknown = [...configDocKeys].filter((k) => !knownRuntimeVars.has(k)).sort();
    expect(unknown).toEqual([]);
  });

  it('does not list unknown variables in .env.example that config.js/worker never read', () => {
    const unknown = [...envExampleKeys].filter((k) => !knownRuntimeVars.has(k)).sort();
    expect(unknown).toEqual([]);
  });
});
