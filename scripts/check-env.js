#!/usr/bin/env node
/**
 * Environment variable provisioning gate.
 *
 * Exits 1 when a required variable is missing, so a GitHub Actions step fails
 * loudly instead of the app booting with silent defaults.
 *
 * Usage:
 *   node scripts/check-env.js            pretty table
 *   node scripts/check-env.js --json     machine readable
 *   node scripts/check-env.js --summary  also append to $GITHUB_STEP_SUMMARY
 */
import { appendFileSync } from 'node:fs';
import { envReport } from '../src/config.js';

const args = new Set(process.argv.slice(2));
const report = envReport(process.env);
const inActions = process.env.GITHUB_ACTIONS === 'true';

const ICON = { provisioned: 'PASS', default: 'WARN', missing: 'FAIL' };
const MARK = { provisioned: '✅', default: '⚠️', missing: '❌' };

if (args.has('--json')) {
  console.log(JSON.stringify(report, null, 2));
} else {
  const widths = {
    name: Math.max(8, ...report.variables.map((v) => v.name.length + (v.required ? 1 : 0))),
    value: Math.max(
      5,
      ...report.variables.map((v) =>
        v.secret && v.provided ? `${v.value} fp:${v.fingerprint}`.length : String(v.value ?? 'not set').length
      )
    ),
    source: Math.max(6, ...report.variables.map((v) => v.source.length)),
  };
  const pad = (s, w) => String(s).padEnd(w);
  const line = '-'.repeat(widths.name + widths.value + widths.source + 22);

  console.log(`\nEnvironment variable report  (APP_ENV=${process.env.APP_ENV ?? 'unset'})`);
  console.log(line);
  console.log(
    `${pad('VARIABLE', widths.name)}  ${pad('VALUE', widths.value)}  ${pad('SOURCE', widths.source)}  STATUS`
  );
  console.log(line);
  for (const v of report.variables) {
    const value = v.secret && v.provided ? `${v.value} fp:${v.fingerprint}` : String(v.value ?? 'not set');
    console.log(
      `${pad(v.name + (v.required ? '*' : ''), widths.name)}  ${pad(value, widths.value)}  ${pad(
        v.source,
        widths.source
      )}  ${ICON[v.status]}`
    );
  }
  console.log(line);
  console.log('* required   secrets show length + sha256 fingerprint only\n');
}

if (args.has('--summary') && process.env.GITHUB_STEP_SUMMARY) {
  const rows = report.variables
    .map((v) => {
      const value = v.secret
        ? v.provided
          ? `${v.value} \`fp:${v.fingerprint}\``
          : '_not set_'
        : `\`${v.value ?? 'not set'}\``;
      return `| \`${v.name}\` | ${value} | ${v.source} | ${MARK[v.status]} ${v.status} |`;
    })
    .join('\n');

  appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    [
      `## Env provisioning — ${process.env.APP_ENV ?? 'unknown'} environment`,
      '',
      `Runner: \`${report.runtime.platform}\` · Node \`${report.runtime.node}\` · ${
        report.variables.filter((v) => v.provided).length
      }/${report.variables.length} variables provisioned`,
      '',
      '| Variable | Value | Expected source | Status |',
      '| --- | --- | --- | --- |',
      rows,
      '',
    ].join('\n') + '\n'
  );
}

if (inActions) {
  for (const name of report.missing) {
    console.log(`::error title=Missing environment variable::${name} was not provisioned`);
  }
  for (const name of report.usingDefault) {
    console.log(`::warning title=Using default value::${name} fell back to its built-in default`);
  }
}

if (!report.valid) {
  console.error(`Provisioning check failed. Missing: ${report.missing.join(', ')}`);
  process.exit(1);
}

console.log('Provisioning check passed: all required environment variables are present.');
