import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

import { loadConfig, publicConfig, envReport, fingerprint } from './config.js';
import { PRODUCTS, findProduct } from './products.js';

const PUBLIC_DIR = fileURLToPath(new URL('../public/', import.meta.url));

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
};

function sendJson(res, status, body) {
  const payload = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(payload);
}

async function readBody(req, limitBytes = 64 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limitBytes) throw new Error('payload too large');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/** Serves ./public with path traversal protection. */
async function serveStatic(res, urlPath) {
  const relative = urlPath === '/' ? 'index.html' : decodeURIComponent(urlPath).replace(/^\/+/, '');
  const target = normalize(join(PUBLIC_DIR, relative));
  if (!target.startsWith(PUBLIC_DIR.endsWith(sep) ? PUBLIC_DIR : PUBLIC_DIR + sep)) {
    res.writeHead(403).end('Forbidden');
    return;
  }
  try {
    const file = await readFile(target);
    res.writeHead(200, { 'content-type': MIME[extname(target)] ?? 'application/octet-stream' });
    res.end(file);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('Not found');
  }
}

export function createApp(env = process.env) {
  const { values } = loadConfig(env);

  return createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`);
    const route = `${req.method} ${url.pathname}`;

    try {
      switch (route) {
        case 'GET /api/health': {
          const report = envReport(env);
          return sendJson(res, report.valid ? 200 : 503, {
            status: report.valid ? 'ok' : 'misconfigured',
            appEnv: values.APP_ENV,
            buildSha: values.BUILD_SHA,
            missing: report.missing,
            uptimeSeconds: Number(process.uptime().toFixed(1)),
          });
        }

        case 'GET /api/config':
          return sendJson(res, 200, publicConfig(values));

        // The point of this project: prove env vars arrived, never leak them.
        case 'GET /api/env-report':
          return sendJson(res, 200, envReport(env));

        case 'GET /api/products': {
          const promos = values.FEATURE_FLAG_PROMOS === true;
          return sendJson(res, 200, {
            currency: values.CURRENCY,
            promosEnabled: promos,
            reviewsEnabled: values.FEATURE_FLAG_REVIEWS === true,
            items: PRODUCTS.map(({ promoPrice, rating, ...p }) => ({
              ...p,
              rating: values.FEATURE_FLAG_REVIEWS === true ? rating : null,
              price: promos ? promoPrice : p.price,
              listPrice: promos ? p.price : null,
            })),
          });
        }

        case 'POST /api/checkout': {
          // Secrets are only *used* server-side; the response proves they exist.
          if (!values.PAYMENT_GATEWAY_SECRET || !values.STORE_API_KEY) {
            return sendJson(res, 503, {
              error: 'payment_not_configured',
              message: 'PAYMENT_GATEWAY_SECRET and STORE_API_KEY must be provisioned.',
            });
          }

          const body = await readBody(req);
          const lines = Array.isArray(body.items) ? body.items : [];
          if (!lines.length) return sendJson(res, 400, { error: 'empty_cart' });

          const promos = values.FEATURE_FLAG_PROMOS === true;
          let total = 0;
          const resolved = [];

          for (const line of lines) {
            const product = findProduct(line.id);
            if (!product) return sendJson(res, 400, { error: 'unknown_product', id: line.id });
            const qty = Number.isInteger(line.qty) && line.qty > 0 ? Math.min(line.qty, 10) : 1;
            if (product.stock < qty) return sendJson(res, 409, { error: 'out_of_stock', id: product.id });
            const unit = promos ? product.promoPrice : product.price;
            total += unit * qty;
            resolved.push({ id: product.id, name: product.name, qty, unit });
          }

          return sendJson(res, 201, {
            orderId: `VM-${randomUUID().slice(0, 8).toUpperCase()}`,
            currency: values.CURRENCY,
            total: Number(total.toFixed(2)),
            items: resolved,
            gateway: {
              // fingerprint, not the secret itself
              credentialFingerprint: fingerprint(values.PAYMENT_GATEWAY_SECRET),
              environment: values.APP_ENV,
            },
          });
        }

        default:
          if (url.pathname.startsWith('/api/')) return sendJson(res, 404, { error: 'not_found', route });
          if (req.method !== 'GET') return sendJson(res, 405, { error: 'method_not_allowed' });
          return serveStatic(res, url.pathname);
      }
    } catch (err) {
      return sendJson(res, 500, { error: 'internal_error', message: err.message });
    }
  });
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === normalize(process.argv[1]);

if (isMain) {
  const { values, missing, valid } = loadConfig();

  if (!valid) {
    console.error('Refusing to start. Missing required environment variables:');
    for (const name of missing) console.error(`  - ${name}`);
    console.error('\nRun `npm run check:env` for the full provisioning report.');
    process.exit(1);
  }

  const port = Number(values.PORT) || 3000;
  createApp().listen(port, () => {
    console.log(`${values.APP_NAME} [${values.APP_ENV}] listening on http://localhost:${port}`);
    console.log(`build=${values.BUILD_SHA} promos=${values.FEATURE_FLAG_PROMOS} reviews=${values.FEATURE_FLAG_REVIEWS}`);
  });
}
