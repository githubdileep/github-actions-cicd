#!/usr/bin/env node
/**
 * Lints every github-env/<name>/env.json before anything tries to use them.
 * Catches folder/name mismatches, duplicate branch mappings, unknown variable
 * names, and secret values accidentally committed into a definition file.
 */
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ENV_SCHEMA } from '../src/config.js';

const ENV_ROOT = fileURLToPath(new URL('../github-env/', import.meta.url));
const KNOWN = new Map(ENV_SCHEMA.map((e) => [e.name, e]));
const SECRET_NAMES = new Set(ENV_SCHEMA.filter((e) => e.secret).map((e) => e.name));
const REQUIRED_VARS = ENV_SCHEMA.filter((e) => e.required && !e.secret).map((e) => e.name);

const errors = [];
const warnings = [];
const branchOwners = new Map();
let checked = 0;

if (!existsSync(ENV_ROOT)) {
  console.error(`Missing github-env/ folder at ${ENV_ROOT}`);
  process.exit(1);
}

for (const dir of readdirSync(ENV_ROOT, { withFileTypes: true })) {
  if (!dir.isDirectory()) continue;
  const rel = `github-env/${dir.name}/env.json`;
  const file = join(ENV_ROOT, dir.name, 'env.json');

  if (!existsSync(file)) {
    errors.push(`${dir.name}/ has no env.json`);
    continue;
  }

  let def;
  try {
    def = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    errors.push(`${rel}: invalid JSON (${err.message})`);
    continue;
  }
  checked += 1;

  for (const key of ['name', 'branch', 'githubEnvironment', 'variables', 'secrets']) {
    if (def[key] === undefined) errors.push(`${rel}: missing key "${key}"`);
  }
  if (def.name && def.name !== dir.name) {
    errors.push(`${rel}: name "${def.name}" does not match folder "${dir.name}"`);
  }

  for (const branch of Array.isArray(def.branch) ? def.branch : [def.branch]) {
    if (!branch) continue;
    if (branchOwners.has(branch)) {
      errors.push(`branch "${branch}" is mapped by both ${branchOwners.get(branch)} and ${dir.name}`);
    } else {
      branchOwners.set(branch, dir.name);
    }
  }

  const variables = def.variables ?? {};
  for (const [name, value] of Object.entries(variables)) {
    if (!KNOWN.has(name)) {
      warnings.push(`${rel}: "${name}" is not in ENV_SCHEMA (src/config.js) and will be ignored by the app`);
    }
    if (SECRET_NAMES.has(name)) {
      errors.push(`${rel}: "${name}" is a secret and must never appear in a committed variables block`);
    }
    if (typeof value !== 'string') {
      errors.push(`${rel}: "${name}" must be a string (got ${typeof value}) so it round-trips through the shell`);
    }
  }

  for (const name of REQUIRED_VARS) {
    if (variables[name] === undefined) errors.push(`${rel}: required variable "${name}" is not defined`);
  }

  for (const entry of def.secrets ?? []) {
    const name = typeof entry === 'string' ? entry : entry.name;
    if (!name) {
      errors.push(`${rel}: a secrets entry has no "name"`);
      continue;
    }
    if (typeof entry === 'object' && 'value' in entry) {
      errors.push(`${rel}: secret "${name}" has a committed "value" — remove it, values belong in GitHub secrets`);
    }
    if (!SECRET_NAMES.has(name)) {
      warnings.push(`${rel}: secret "${name}" is not marked secret in ENV_SCHEMA`);
    }
  }

  for (const name of SECRET_NAMES) {
    const listed = (def.secrets ?? []).some((e) => (typeof e === 'string' ? e : e.name) === name);
    const requiredByApp = KNOWN.get(name).required;
    if (!listed && requiredByApp) errors.push(`${rel}: required secret "${name}" is not listed`);
  }
}

console.log(`Validated ${checked} environment definition(s). Branch mapping:`);
for (const [branch, env] of branchOwners) console.log(`  ${branch} -> ${env}`);

for (const w of warnings) {
  console.log(`WARN  ${w}`);
  if (process.env.GITHUB_ACTIONS === 'true') console.log(`::warning::${w}`);
}
for (const e of errors) {
  console.error(`ERROR ${e}`);
  if (process.env.GITHUB_ACTIONS === 'true') console.log(`::error title=Invalid env definition::${e}`);
}

if (errors.length) {
  console.error(`\n${errors.length} problem(s) found in github-env/.`);
  process.exit(1);
}
console.log('\nAll environment definitions are valid.');
