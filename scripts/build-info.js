#!/usr/bin/env node
/**
 * "Build" step: bakes the non-secret configuration into dist/build-info.json.
 * Demonstrates that variables are available at build time, not just runtime.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { loadConfig, publicConfig } from '../src/config.js';

const { values, missing, usingDefault } = loadConfig();

const buildInfo = {
  builtAt: new Date().toISOString(),
  config: publicConfig(values),
  provisioning: { missing, usingDefault },
  github: {
    workflow: process.env.GITHUB_WORKFLOW ?? null,
    runId: process.env.GITHUB_RUN_ID ?? null,
    runAttempt: process.env.GITHUB_RUN_ATTEMPT ?? null,
    ref: process.env.GITHUB_REF_NAME ?? null,
    actor: process.env.GITHUB_ACTOR ?? null,
    environment: process.env.APP_ENV ?? null,
  },
};

mkdirSync('dist', { recursive: true });
writeFileSync('dist/build-info.json', JSON.stringify(buildInfo, null, 2) + '\n');

console.log('Wrote dist/build-info.json');
console.log(JSON.stringify(buildInfo.config, null, 2));

if (missing.length) {
  console.error(`Build produced with missing required variables: ${missing.join(', ')}`);
  process.exit(1);
}
