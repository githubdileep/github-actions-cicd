#!/usr/bin/env node
/**
 * Pushes the `variables` block of github-env/<env>/env.json into the matching
 * GitHub Environment, so "Settings > Environments > <name> > Variables" ends up
 * as an exact mirror of the committed file.
 *
 * Endpoints (see https://docs.github.com/en/rest/actions/variables):
 *   GET    /repos/{owner}/{repo}/environments/{env}/variables
 *   POST   /repos/{owner}/{repo}/environments/{env}/variables          -> 201
 *   PATCH  /repos/{owner}/{repo}/environments/{env}/variables/{name}   -> 204
 *   DELETE /repos/{owner}/{repo}/environments/{env}/variables/{name}   -> 204
 *
 * Token: the built-in GITHUB_TOKEN cannot write environment variables. Supply a
 * PAT via $ENV_SYNC_TOKEN (fine-grained: "Environments" repository permission,
 * read and write; classic: `repo` scope).
 *
 * Usage:
 *   node scripts/sync-github-env.js --env dev --dry-run
 *   node scripts/sync-github-env.js --env dev
 *   node scripts/sync-github-env.js --env dev --prune
 *   node scripts/sync-github-env.js --env dev --check-secrets
 */
import { appendFileSync } from 'node:fs';
import { loadDefinitions, resolveTarget, EnvDefError } from '../src/env-defs.js';

const API = 'https://api.github.com';
const argv = process.argv.slice(2);
const flag = (name) => {
  const i = argv.indexOf(`--${name}`);
  return i !== -1 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : undefined;
};
const has = (name) => argv.includes(`--${name}`);

const dryRun = has('dry-run');
const prune = has('prune');
const inActions = process.env.GITHUB_ACTIONS === 'true';

function fail(message, hint) {
  console.error(`\nSync failed: ${message}`);
  if (hint) console.error(hint);
  if (inActions) console.log(`::error title=Env variable sync failed::${message}`);
  process.exit(1);
}

// ---------------------------------------------------------------- inputs
let def;
try {
  ({ def } = resolveTarget(loadDefinitions(), { env: flag('env'), branch: flag('branch') }));
} catch (err) {
  if (err instanceof EnvDefError) fail(err.message, err.hint);
  throw err;
}

const slug = flag('repo') ?? process.env.GITHUB_REPOSITORY;
if (!slug || !slug.includes('/')) {
  fail('cannot determine the repository', 'Pass --repo owner/name or set $GITHUB_REPOSITORY.');
}
const [owner, repo] = slug.split('/');

const token = process.env.ENV_SYNC_TOKEN || process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
const envName = def.githubEnvironment;
const encodedEnv = encodeURIComponent(envName);

// Without a token we can still show what the file *wants*, which keeps
// pull request checks useful on forks where secrets are not available.
if (!token) {
  if (!dryRun) {
    fail(
      'no API token available',
      'Set $ENV_SYNC_TOKEN to a PAT with the "Environments" repository permission (read and write).'
    );
  }
  console.log(`\nOffline plan for GitHub Environment "${envName}" (no token, nothing will be changed)\n`);
  for (const [name, value] of Object.entries(def.variables)) console.log(`  would ensure ${name} = ${value}`);
  console.log(`\n${Object.keys(def.variables).length} variable(s) declared in github-env/${def.name}/env.json\n`);
  process.exit(0);
}

async function api(method, path, body) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${token}`,
      'x-github-api-version': '2022-11-28',
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

  const text = await res.text();
  let json;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  return { status: res.status, ok: res.ok, json, text };
}

function explain(res) {
  if (res.status === 401) return 'token is invalid or expired';
  if (res.status === 403) return 'token lacks the "Environments" repository permission (read and write)';
  if (res.status === 404) return 'environment or repository not found';
  return res.json?.message ?? res.text?.slice(0, 200) ?? `HTTP ${res.status}`;
}

// ---------------------------------------------------------------- preflight
const envList = await api('GET', `/repos/${owner}/${repo}/environments`);
if (!envList.ok) {
  fail(`could not list environments for ${slug} (${explain(envList)})`, 'Check the token and the repository slug.');
}

const available = (envList.json?.environments ?? []).map((e) => e.name);
if (!available.includes(envName)) {
  fail(
    `github-env/${def.name}/env.json points at GitHub Environment "${envName}", which does not exist in ${slug}`,
    `Environments that do exist: ${available.length ? available.join(', ') : '(none)'}\n` +
      `Either create "${envName}" under Settings > Environments, or change "githubEnvironment" in the JSON to match.`
  );
}

// ---------------------------------------------------------------- diff
const existing = new Map();
for (let page = 1; ; page += 1) {
  const res = await api('GET', `/repos/${owner}/${repo}/environments/${encodedEnv}/variables?per_page=30&page=${page}`);
  if (!res.ok) fail(`could not read variables for "${envName}" (${explain(res)})`);
  const batch = res.json?.variables ?? [];
  for (const v of batch) existing.set(v.name, String(v.value));
  if (batch.length < 30) break;
}

const plan = [];
for (const [name, value] of Object.entries(def.variables)) {
  const current = existing.get(name);
  if (current === undefined) plan.push({ name, value, action: 'create' });
  else if (current !== String(value)) plan.push({ name, value, action: 'update', from: current });
  else plan.push({ name, value, action: 'unchanged' });
}
if (prune) {
  for (const [name, value] of existing) {
    if (!(name in def.variables)) plan.push({ name, value, action: 'delete' });
  }
}

// ---------------------------------------------------------------- apply
const applied = [];
for (const item of plan) {
  if (item.action === 'unchanged' || dryRun) {
    applied.push({ ...item, result: dryRun && item.action !== 'unchanged' ? 'planned' : 'skipped' });
    continue;
  }

  const base = `/repos/${owner}/${repo}/environments/${encodedEnv}/variables`;
  let res;
  if (item.action === 'create') res = await api('POST', base, { name: item.name, value: item.value });
  else if (item.action === 'update') {
    res = await api('PATCH', `${base}/${encodeURIComponent(item.name)}`, { name: item.name, value: item.value });
  } else res = await api('DELETE', `${base}/${encodeURIComponent(item.name)}`);

  if (!res.ok) fail(`${item.action} of "${item.name}" failed (${explain(res)})`);
  applied.push({ ...item, result: 'done' });
}

// ---------------------------------------------------------------- verify
let verified = 0;
if (!dryRun) {
  const after = await api('GET', `/repos/${owner}/${repo}/environments/${encodedEnv}/variables?per_page=100`);
  if (!after.ok) fail(`could not verify variables for "${envName}" (${explain(after)})`);
  const now = new Map((after.json?.variables ?? []).map((v) => [v.name, String(v.value)]));

  const wrong = Object.entries(def.variables).filter(([name, value]) => now.get(name) !== String(value));
  if (wrong.length) {
    fail(`verification failed for: ${wrong.map(([n]) => n).join(', ')}`, 'GitHub did not return the values we wrote.');
  }
  verified = Object.keys(def.variables).length;
}

// ---------------------------------------------------------------- secrets
let secretReport = [];
if (has('check-secrets')) {
  const res = await api('GET', `/repos/${owner}/${repo}/environments/${encodedEnv}/secrets?per_page=100`);
  if (res.ok) {
    const names = new Set((res.json?.secrets ?? []).map((s) => s.name));
    secretReport = def.secrets.map((entry) => {
      const name = typeof entry === 'string' ? entry : entry.name;
      const required = typeof entry === 'string' ? true : entry.required !== false;
      return { name, required, present: names.has(name) };
    });
    const missing = secretReport.filter((s) => s.required && !s.present).map((s) => s.name);
    if (missing.length) {
      console.log(`::warning title=Environment secrets missing::${missing.join(', ')} not found in "${envName}"`);
    }
  } else {
    console.log(`Skipping secret name check: ${explain(res)}`);
  }
}

// ---------------------------------------------------------------- report
const ICON = { create: '+', update: '~', unchanged: '=', delete: '-' };
const pad = (s, w) => String(s).padEnd(w);
const wName = Math.max(10, ...plan.map((p) => p.name.length));
const wValue = Math.max(6, ...plan.map((p) => String(p.value).length));

console.log(`\n${dryRun ? 'Planned' : 'Applied'} sync: github-env/${def.name}/env.json -> ${slug} environment "${envName}"`);
console.log('-'.repeat(wName + wValue + 30));
for (const item of applied) {
  const detail = item.action === 'update' ? `was "${item.from}"` : item.action;
  console.log(`${ICON[item.action]} ${pad(item.name, wName)}  ${pad(item.value, wValue)}  ${detail}`);
}
console.log('-'.repeat(wName + wValue + 30));

const counts = plan.reduce((acc, p) => ({ ...acc, [p.action]: (acc[p.action] ?? 0) + 1 }), {});
console.log(
  `create ${counts.create ?? 0} · update ${counts.update ?? 0} · unchanged ${counts.unchanged ?? 0}` +
    (prune ? ` · delete ${counts.delete ?? 0}` : '')
);
if (verified) console.log(`Verified ${verified} variable(s) by reading them back from GitHub.`);
if (dryRun) console.log('Dry run: no changes were sent to GitHub.');

for (const s of secretReport) {
  console.log(`secret ${s.name}: ${s.present ? 'present' : s.required ? 'MISSING (required)' : 'not set (optional)'}`);
}

if (process.env.GITHUB_OUTPUT) {
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    [
      `environment=${def.name}`,
      `github_environment=${envName}`,
      `created=${counts.create ?? 0}`,
      `updated=${counts.update ?? 0}`,
      `unchanged=${counts.unchanged ?? 0}`,
      `deleted=${counts.delete ?? 0}`,
      `changed=${(counts.create ?? 0) + (counts.update ?? 0) + (counts.delete ?? 0)}`,
      '',
    ].join('\n')
  );
}

if (process.env.GITHUB_STEP_SUMMARY) {
  const rows = applied
    .map((i) => `| \`${i.name}\` | \`${i.value}\` | ${i.action}${i.from !== undefined ? ` (was \`${i.from}\`)` : ''} |`)
    .join('\n');
  appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    [
      `## ${dryRun ? 'Planned' : 'Synced'} environment variables — \`${envName}\``,
      '',
      `Source: \`github-env/${def.name}/env.json\` · ${dryRun ? 'dry run' : `${verified} variable(s) verified`}`,
      '',
      '| Variable | Value | Action |',
      '| --- | --- | --- |',
      rows,
      '',
      ...(secretReport.length
        ? [
            '### Environment secrets (names only)',
            '',
            ...secretReport.map((s) => `- \`${s.name}\`: ${s.present ? '✅ present' : s.required ? '❌ missing' : '⚠️ not set'}`),
            '',
          ]
        : []),
    ].join('\n') + '\n'
  );
}

console.log(`\n${dryRun ? 'Plan complete.' : `Environment "${envName}" now mirrors github-env/${def.name}/env.json.`}\n`);
