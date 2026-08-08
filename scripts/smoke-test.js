#!/usr/bin/env node
/**
 * Boots the store on an ephemeral port and asserts the API reflects the
 * environment variables that were provisioned. Exits non-zero on any failure.
 */
import { once } from 'node:events';
import { createApp } from '../src/server.js';
import { loadConfig, fingerprint } from '../src/config.js';

const results = [];
let failures = 0;

function check(name, condition, detail = '') {
  if (condition) {
    results.push(`  ok    ${name}`);
  } else {
    failures += 1;
    results.push(`  FAIL  ${name}${detail ? ` -> ${detail}` : ''}`);
  }
}

const { values, valid, missing } = loadConfig();
if (!valid) {
  console.error(`Cannot smoke test: missing required env vars: ${missing.join(', ')}`);
  process.exit(1);
}

const server = createApp();
server.listen(0);
await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

try {
  const health = await fetch(`${base}/api/health`).then((r) => r.json());
  check('health reports ok', health.status === 'ok', JSON.stringify(health));
  check('health echoes APP_ENV', health.appEnv === values.APP_ENV, `${health.appEnv} !== ${values.APP_ENV}`);
  check('health echoes BUILD_SHA', health.buildSha === values.BUILD_SHA);

  const config = await fetch(`${base}/api/config`).then((r) => r.json());
  check('config exposes APP_NAME', config.appName === values.APP_NAME);
  check('config exposes API_BASE_URL', config.apiBaseUrl === values.API_BASE_URL);
  check('config exposes CURRENCY', config.currency === values.CURRENCY);
  check('promos flag matches FEATURE_FLAG_PROMOS', config.features.promos === values.FEATURE_FLAG_PROMOS);
  check('no secret leaks into /api/config', !JSON.stringify(config).includes(values.STORE_API_KEY));

  const catalog = await fetch(`${base}/api/products`).then((r) => r.json());
  check('catalog returns products', Array.isArray(catalog.items) && catalog.items.length > 0);
  check('catalog honours promo flag', catalog.promosEnabled === values.FEATURE_FLAG_PROMOS);
  check(
    'promo pricing applied when flag on',
    !values.FEATURE_FLAG_PROMOS || catalog.items.every((i) => i.listPrice === null || i.price < i.listPrice)
  );

  const report = await fetch(`${base}/api/env-report`).then((r) => r.json());
  check('env report valid', report.valid === true, `missing: ${report.missing}`);
  check(
    'secret values masked in env report',
    report.variables.filter((v) => v.secret).every((v) => !v.provided || v.value.startsWith('masked'))
  );
  check('no raw secret anywhere in env report', !JSON.stringify(report).includes(values.PAYMENT_GATEWAY_SECRET));

  const order = await fetch(`${base}/api/checkout`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ items: [{ id: 'kb-mx-01', qty: 2 }, { id: 'ss-pro-05', qty: 1 }] }),
  }).then((r) => r.json());
  check('checkout succeeds with provisioned secrets', Boolean(order.orderId), JSON.stringify(order));
  check('checkout total computed', typeof order.total === 'number' && order.total > 0);
  check(
    'gateway fingerprint matches PAYMENT_GATEWAY_SECRET',
    order.gateway?.credentialFingerprint === fingerprint(values.PAYMENT_GATEWAY_SECRET)
  );

  const guarded = createApp({ ...process.env, PAYMENT_GATEWAY_SECRET: '' });
  guarded.listen(0);
  await once(guarded, 'listening');
  const guardedRes = await fetch(`http://127.0.0.1:${guarded.address().port}/api/checkout`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ items: [{ id: 'kb-mx-01', qty: 1 }] }),
  });
  check('checkout blocked when payment secret absent', guardedRes.status === 503);
  guarded.close();

  const notFound = await fetch(`${base}/api/nope`);
  check('unknown api route 404s', notFound.status === 404);

  const page = await fetch(`${base}/`);
  check('storefront html served', page.status === 200 && (await page.text()).includes('VoltMart'));

  const traversal = await fetch(`${base}/../package.json`);
  check('path traversal blocked', traversal.status === 403 || traversal.status === 404);
} finally {
  server.close();
}

console.log(`\nSmoke test (APP_ENV=${values.APP_ENV})`);
console.log(results.join('\n'));
console.log(`\n${results.length - failures}/${results.length} checks passed\n`);

if (failures) {
  if (process.env.GITHUB_ACTIONS === 'true') {
    console.log(`::error title=Smoke test failed::${failures} check(s) failed`);
  }
  process.exit(1);
}
