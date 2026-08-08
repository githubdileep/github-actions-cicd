# VoltMart — env var provisioning testbed

A small electronics storefront whose entire visible behaviour is driven by environment
variables, wrapped in GitHub Actions workflows that prove those variables were actually
provisioned. Zero npm dependencies, so CI needs no install step.

## What it verifies

| Source in GitHub | Example variable | How you see it landed |
| --- | --- | --- |
| Repository variable | `APP_NAME`, `CURRENCY`, `SUPPORT_EMAIL` | store title, price formatting, support link |
| Environment variable | `APP_ENV`, `API_BASE_URL`, `FEATURE_FLAG_*` | env banner colour, promo pricing, review stars |
| Repository secret | `STORE_API_KEY` | presence + SHA-256 fingerprint only |
| Environment secret | `PAYMENT_GATEWAY_SECRET`, `ANALYTICS_TOKEN` | checkout succeeds; response returns a fingerprint |
| GitHub context | `BUILD_SHA` (`github.sha`) | footer + `dist/build-info.json` |
| `$GITHUB_ENV` | `RELEASE_TAG` (derived in one step) | asserted in a later step |

Secret values never reach the browser or the logs. The app reports length plus the first
8 hex chars of the SHA-256 hash, which is enough to confirm *which* secret arrived without
disclosing it.

## Run it locally

```cmd
copy .env.example .env
npm run dev
```

Then open http://localhost:3000. The `Env diagnostics` section on the page is the live
provisioning report.

```cmd
npm run check:env    :: table of every variable, exits 1 if a required one is missing
npm run smoke        :: 21 assertions that the API reflects the provisioned config
npm run build        :: writes dist/build-info.json from the current env
```

`npm run dev` uses Node's built-in `--env-file`, so no dotenv package is required
(needs Node 20.6+).

## API

| Route | Purpose |
| --- | --- |
| `GET /api/health` | `ok` or `misconfigured` plus the list of missing variables |
| `GET /api/config` | non-secret config handed to the browser |
| `GET /api/env-report` | full provisioning report, secrets masked |
| `GET /api/products` | catalog; pricing and ratings follow the feature flags |
| `POST /api/checkout` | returns 503 unless both payment secrets are provisioned |

## GitHub setup

1. Create the environments under **Settings → Environments**: `development`, `staging`,
   `production`.
2. Add **repository variables** (Settings → Secrets and variables → Actions → Variables):
   `APP_NAME`, `CURRENCY`, `SUPPORT_EMAIL`.
3. Add **repository secret** `STORE_API_KEY`.
4. Per environment, add variables `APP_ENV`, `API_BASE_URL`, `FEATURE_FLAG_PROMOS`,
   `FEATURE_FLAG_REVIEWS` and secrets `PAYMENT_GATEWAY_SECRET`, `ANALYTICS_TOKEN`.
   Use a *different* value per environment so the fingerprints differ in the logs — that
   is the clearest proof that environment scoping works.
5. Push to `main` (or open a PR) to trigger `CI`, or run
   **Actions → Env provisioning check (manual)** for a single environment.

Values are fake test credentials; anything non-empty works.

## Workflows

`.github/workflows/ci.yml`

- `env-provisioning` job, matrixed over the three environments. Each leg binds
  `environment:`, asserts the secrets are non-empty, prints the provisioning table into
  the job summary, builds, smoke tests, boots the server and curls the live endpoints,
  then uploads `build-info.json` as an artifact.
- `negative-check` job runs the same gate with **nothing** provisioned and fails the build
  if the gate passes. Without this you cannot tell a working check from a no-op.

`.github/workflows/env-provisioning.yml`

- `workflow_dispatch` with an environment picker, plus an optional strict mode that fails
  when any variable silently fell back to its default.

Note on protection rules: a job with `environment: production` waits for approval if that
environment has required reviewers, so CI will pause on the production matrix leg. Either
approve it, remove the reviewers for testing, or trim the matrix in `ci.yml`.

## Precedence, briefly

Step `env:` beats job `env:`, which beats workflow `env:`. Within a `${{ vars.X }}`
expression, an environment variable of the same name shadows the repository one. Values
appended to `$GITHUB_ENV` apply to subsequent steps in the same job, never the current one.

## Layout

```
src/config.js          env schema, validation, masking, fingerprints
src/server.js          zero-dependency HTTP server + API
src/products.js        catalog
public/                storefront UI and the diagnostics table
scripts/check-env.js   CI gate + job summary writer
scripts/smoke-test.js  end-to-end assertions
scripts/build-info.js  bakes config into dist/build-info.json
```
