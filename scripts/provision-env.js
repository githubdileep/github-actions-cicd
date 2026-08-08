#!/usr/bin/env node
/**
 * Provisions one environment from github-env/<name>/env.json.
 *
 * Resolution order for the target environment:
 *   1. --env <name>
 *   2. $ENV_TARGET
 *   3. branch match: --branch <name>, else $GITHUB_REF_NAME, else current git branch
 *
 * Value precedence (lowest to highest):
 *   github-env/<name>/env.json  ->  GitHub Actions vars  ->  already-set process env
 *
 * Secrets are never read from the JSON file. The file only lists their names;
 * values come from the GitHub secrets context (or the local shell).
 *
 * Usage:
 *   node scripts/provision-env.js --env dev
 *   node scripts/provision-env.js --branch stage --summary
 *   node scripts/provision-env.js --env dev --write-dotenv
 */
import { readFileSync, writeFileSync, appendFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execSync } from 'node:child_process';
import { fingerprint } from '../src/config.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const ENV_ROOT = join(ROOT, 'github-env');

// ---------------------------------------------------------------- args
const argv = process.argv.slice(2);
const flag = (name) => {
  const i = argv.indexOf(`--${name}`);
  return i !== -1 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : undefined;
};
const has = (name) => argv.includes(`--${name}`);

const fail = (message, hint) => {
  console.error(`\nProvisioning failed: ${message}`);
  if (hint) console.error(hint);
  if (process.env.GITHUB_ACTIONS === 'true') {
    console.log(`::error title=Env provisioning failed::${message}`);
  }
  process.exit(1);
};

// ---------------------------------------------------------------- discover
function loadDefinitions() {
  if (!existsSync(ENV_ROOT)) fail(`missing github-env/ folder at ${ENV_ROOT}`);

  const defs = [];
  for (const dir of readdirSync(ENV_ROOT, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const file = join(ENV_ROOT, dir.name, 'env.json');
    if (!existsSync(file)) continue;

    let json;
    try {
      json = JSON.parse(readFileSync(file, 'utf8'));
    } catch (err) {
      fail(`${dir.name}/env.json is not valid JSON: ${err.message}`);
    }

    for (const key of ['name', 'branch', 'githubEnvironment', 'variables', 'secrets']) {
      if (json[key] === undefined) fail(`${dir.name}/env.json is missing required key "${key}"`);
    }
    if (json.name !== dir.name) {
      fail(`${dir.name}/env.json declares name "${json.name}" but lives in folder "${dir.name}"`);
    }
    if (typeof json.variables !== 'object' || Array.isArray(json.variables)) {
      fail(`${dir.name}/env.json "variables" must be an object`);
    }
    if (!Array.isArray(json.secrets)) fail(`${dir.name}/env.json "secrets" must be an array`);

    defs.push({ ...json, dir: dir.name, file });
  }

  if (!defs.length) fail('no github-env/<name>/env.json files found');
  return defs;
}

function currentBranch() {
  if (flag('branch')) return flag('branch');
  if (process.env.GITHUB_HEAD_REF) return process.env.GITHUB_HEAD_REF; // pull_request
  if (process.env.GITHUB_REF_NAME) return process.env.GITHUB_REF_NAME;
  try {
    return execSync('git rev-parse --abbrev-ref HEAD', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return undefined;
  }
}

function resolveTarget(defs) {
  const explicit = flag('env') ?? process.env.ENV_TARGET;
  if (explicit) {
    const found = defs.find((d) => d.name === explicit);
    if (!found) fail(`unknown environment "${explicit}"`, `Available: ${defs.map((d) => d.name).join(', ')}`);
    return { def: found, via: `--env ${explicit}` };
  }

  const branch = currentBranch();
  if (!branch) fail('could not determine the target environment', 'Pass --env <name> or --branch <name>.');

  const branches = (d) => (Array.isArray(d.branch) ? d.branch : [d.branch]);
  const found = defs.find((d) => branches(d).includes(branch));
  if (!found) {
    fail(
      `branch "${branch}" is not mapped to any environment`,
      `Mapped branches: ${defs.map((d) => `${branches(d).join('|')} -> ${d.name}`).join(', ')}`
    );
  }
  return { def: found, via: `branch "${branch}"` };
}

// ---------------------------------------------------------------- merge
function parseContext(name) {
  const raw = process.env[name];
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    console.log(`::warning::${name} was set but is not valid JSON; ignoring it`);
    return {};
  }
}

const defs = loadDefinitions();
const { def, via } = resolveTarget(defs);
const githubVars = parseContext('VARS_CONTEXT');
const githubSecrets = parseContext('SECRETS_CONTEXT');

const nonEmpty = (v) => v !== undefined && v !== null && String(v).trim() !== '';

const variables = [];
for (const [name, fileValue] of Object.entries(def.variables)) {
  let value = fileValue;
  let origin = `github-env/${def.name}/env.json`;

  if (nonEmpty(githubVars[name])) {
    value = githubVars[name];
    origin = 'GitHub Actions vars (override)';
  }
  if (nonEmpty(process.env[name]) && process.env[name] !== String(fileValue)) {
    value = process.env[name];
    origin = 'pre-existing process env (override)';
  }
  variables.push({ name, value: String(value), origin });
}

const secrets = [];
const missingSecrets = [];
for (const entry of def.secrets) {
  const name = typeof entry === 'string' ? entry : entry.name;
  const required = typeof entry === 'string' ? true : entry.required !== false;
  const scope = typeof entry === 'string' ? 'unknown' : (entry.scope ?? 'unknown');

  const value = nonEmpty(githubSecrets[name]) ? githubSecrets[name] : process.env[name];
  const provided = nonEmpty(value);
  if (!provided && required) missingSecrets.push(name);

  secrets.push({
    name,
    required,
    scope,
    provided,
    value: provided ? String(value) : undefined,
    origin: nonEmpty(githubSecrets[name]) ? 'GitHub secrets context' : provided ? 'process env' : 'not provisioned',
  });
}

// ---------------------------------------------------------------- emit
const inActions = process.env.GITHUB_ACTIONS === 'true';

// Mask before anything else so no derived output can leak a value.
if (inActions) {
  for (const s of secrets) if (s.provided) console.log(`::add-mask::${s.value}`);
}

function appendToGithubEnv(pairs) {
  const target = process.env.GITHUB_ENV;
  if (!target) return false;
  const body = pairs
    .map(([name, value]) => {
      const delimiter = `__EOF_${name}_${Math.random().toString(36).slice(2, 10)}__`;
      return `${name}<<${delimiter}\n${value}\n${delimiter}`;
    })
    .join('\n');
  appendFileSync(target, body + '\n');
  return true;
}

const exported = [
  ...variables.map((v) => [v.name, v.value]),
  ...secrets.filter((s) => s.provided).map((s) => [s.name, s.value]),
  ['ENV_TARGET', def.name],
  ['GITHUB_ENVIRONMENT_NAME', def.githubEnvironment],
];

const wroteGithubEnv = appendToGithubEnv(exported);

if (process.env.GITHUB_OUTPUT) {
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    [
      `environment=${def.name}`,
      `github_environment=${def.githubEnvironment}`,
      `app_env=${variables.find((v) => v.name === 'APP_ENV')?.value ?? ''}`,
      `secrets_provisioned=${secrets.filter((s) => s.provided).length}`,
      `secrets_missing=${missingSecrets.join(',')}`,
      '',
    ].join('\n')
  );
}

if (has('write-dotenv')) {
  const lines = [
    `# Generated by scripts/provision-env.js from github-env/${def.name}/env.json`,
    `# Do not commit. Secret values below come from your shell, not the JSON file.`,
    ...exported.map(([name, value]) => `${name}=${value}`),
  ];
  writeFileSync(join(ROOT, '.env'), lines.join('\n') + '\n');
}

// ---------------------------------------------------------------- report
const pad = (s, w) => String(s).padEnd(w);
const wName = Math.max(10, ...[...variables, ...secrets].map((r) => r.name.length));
const wValue = Math.max(6, ...variables.map((v) => v.value.length), 22);

console.log(`\nEnvironment: ${def.name}  (resolved via ${via})`);
console.log(`Definition : github-env/${def.name}/env.json`);
console.log(`GitHub env : ${def.githubEnvironment}`);
console.log(`Branch     : ${Array.isArray(def.branch) ? def.branch.join(', ') : def.branch}`);
console.log('-'.repeat(wName + wValue + 40));
console.log(`${pad('VARIABLE', wName)}  ${pad('VALUE', wValue)}  ORIGIN`);
console.log('-'.repeat(wName + wValue + 40));
for (const v of variables) console.log(`${pad(v.name, wName)}  ${pad(v.value, wValue)}  ${v.origin}`);
for (const s of secrets) {
  const shown = s.provided ? `masked (${s.value.length} chars)` : s.required ? 'MISSING (required)' : 'not set';
  const fp = s.provided ? ` fp:${fingerprint(s.value)}` : '';
  console.log(`${pad(s.name, wName)}  ${pad(shown + fp, wValue)}  secret / ${s.scope} / ${s.origin}`);
}
console.log('-'.repeat(wName + wValue + 40));
console.log(wroteGithubEnv ? 'Exported to $GITHUB_ENV for subsequent steps.' : 'Not in Actions: nothing written to $GITHUB_ENV.');
if (has('write-dotenv')) console.log('Wrote .env for local use.');

if (has('summary') && process.env.GITHUB_STEP_SUMMARY) {
  const rows = [
    ...variables.map((v) => `| \`${v.name}\` | \`${v.value}\` | variable | ${v.origin} | ✅ |`),
    ...secrets.map((s) => {
      const value = s.provided ? `masked \`fp:${fingerprint(s.value)}\`` : '_not set_';
      const status = s.provided ? '✅' : s.required ? '❌' : '⚠️';
      return `| \`${s.name}\` | ${value} | secret (${s.scope}) | ${s.origin} | ${status} |`;
    }),
  ].join('\n');

  appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    [
      `## Provisioned \`${def.name}\` from \`github-env/${def.name}/env.json\``,
      '',
      `Resolved via ${via} · GitHub Environment \`${def.githubEnvironment}\``,
      '',
      '| Name | Value | Kind | Origin | Status |',
      '| --- | --- | --- | --- | --- |',
      rows,
      '',
    ].join('\n') + '\n'
  );
}

if (missingSecrets.length) {
  if (inActions) {
    for (const name of missingSecrets) {
      console.log(
        `::error title=Secret not provisioned::${name} is required by github-env/${def.name}/env.json but was not found in the ${def.githubEnvironment} environment`
      );
    }
  }
  fail(
    `required secrets missing for "${def.name}": ${missingSecrets.join(', ')}`,
    `Add them under Settings > Environments > ${def.githubEnvironment} (or as repository secrets).`
  );
}

console.log(`\nProvisioned "${def.name}" successfully.\n`);
