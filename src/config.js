import { createHash } from 'node:crypto';

/**
 * Single source of truth for every environment variable the app consumes.
 *
 * secret: true  -> value is never echoed anywhere, only presence + fingerprint
 * required      -> app refuses to start (and CI fails) when the value is missing
 */
export const ENV_SCHEMA = [
  { name: 'APP_NAME', required: true, default: 'VoltMart Electronics', source: 'repository variable' },
  { name: 'APP_ENV', required: true, default: 'local', source: 'environment variable' },
  { name: 'PORT', required: false, default: '3000', type: 'number', source: 'workflow env' },
  { name: 'API_BASE_URL', required: true, default: 'http://localhost:3000', source: 'environment variable' },
  { name: 'CURRENCY', required: false, default: 'USD', source: 'repository variable' },
  { name: 'SUPPORT_EMAIL', required: false, default: 'support@voltmart.test', source: 'repository variable' },
  { name: 'FEATURE_FLAG_PROMOS', required: false, default: 'false', type: 'boolean', source: 'environment variable' },
  { name: 'FEATURE_FLAG_REVIEWS', required: false, default: 'false', type: 'boolean', source: 'environment variable' },
  { name: 'BUILD_SHA', required: false, default: 'local-dev', source: 'github context' },
  { name: 'STORE_API_KEY', required: true, secret: true, source: 'repository secret' },
  { name: 'PAYMENT_GATEWAY_SECRET', required: true, secret: true, source: 'environment secret' },
  { name: 'ANALYTICS_TOKEN', required: false, secret: true, source: 'environment secret' },
];

const TRUTHY = new Set(['1', 'true', 'yes', 'on', 'enabled']);

function coerce(raw, type) {
  if (type === 'boolean') return TRUTHY.has(String(raw).trim().toLowerCase());
  if (type === 'number') return Number(raw);
  return raw;
}

/** Short, non-reversible fingerprint so you can confirm *which* secret landed. */
export function fingerprint(value) {
  return createHash('sha256').update(String(value)).digest('hex').slice(0, 8);
}

/**
 * Reads process.env against the schema.
 * @param {NodeJS.ProcessEnv} env
 */
export function loadConfig(env = process.env) {
  const values = {};
  const missing = [];
  const usingDefault = [];

  for (const entry of ENV_SCHEMA) {
    const raw = env[entry.name];
    const provided = raw !== undefined && String(raw).trim() !== '';

    if (!provided) {
      if (entry.required && entry.default === undefined) {
        missing.push(entry.name);
        continue;
      }
      if (entry.default !== undefined) usingDefault.push(entry.name);
    }

    const effective = provided ? raw : entry.default;
    values[entry.name] = effective === undefined ? undefined : coerce(effective, entry.type);
  }

  return { values, missing, usingDefault, valid: missing.length === 0 };
}

/** Safe-to-ship-to-the-browser slice of the config. */
export function publicConfig(values) {
  return {
    appName: values.APP_NAME,
    appEnv: values.APP_ENV,
    apiBaseUrl: values.API_BASE_URL,
    currency: values.CURRENCY,
    supportEmail: values.SUPPORT_EMAIL,
    buildSha: values.BUILD_SHA,
    features: {
      promos: values.FEATURE_FLAG_PROMOS,
      reviews: values.FEATURE_FLAG_REVIEWS,
    },
  };
}

/**
 * Provisioning report: proves each variable arrived without leaking secrets.
 */
export function envReport(env = process.env) {
  const { values, missing, usingDefault, valid } = loadConfig(env);

  const variables = ENV_SCHEMA.map((entry) => {
    const raw = env[entry.name];
    const provided = raw !== undefined && String(raw).trim() !== '';
    const row = {
      name: entry.name,
      source: entry.source,
      required: Boolean(entry.required),
      secret: Boolean(entry.secret),
      provided,
      usingDefault: !provided && entry.default !== undefined,
      status: provided ? 'provisioned' : entry.required && entry.default === undefined ? 'missing' : 'default',
    };

    if (entry.secret) {
      row.value = provided ? `masked (${String(raw).length} chars)` : null;
      row.fingerprint = provided ? fingerprint(raw) : null;
    } else {
      row.value = values[entry.name] === undefined ? null : String(values[entry.name]);
    }
    return row;
  });

  return {
    valid,
    missing,
    usingDefault,
    checkedAt: new Date().toISOString(),
    runtime: { node: process.version, platform: process.platform },
    variables,
  };
}
