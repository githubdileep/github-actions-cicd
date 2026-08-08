# VoltMart — env var provisioning testbed

A small electronics storefront whose entire visible behaviour is driven by environment
variables, wrapped in GitHub Actions workflows that prove those variables were actually
provisioned. Zero npm dependencies, so CI needs no install step.

## How provisioning works

Each environment owns a folder with a JSON definition:

```
github-env/dev/env.json     branch dev    -> GitHub Environment "dev"
github-env/stage/env.json   branch stage  -> GitHub Environment "stage"
github-env/prod/env.json    branch prod   -> GitHub Environment "prod"
```

`scripts/provision-env.js` figures out which folder applies (from `--env`, `$ENV_TARGET`,
or the branch), merges the JSON with GitHub's `vars`, pulls secret *values* from GitHub's
`secrets`, and writes everything into `$GITHUB_ENV` so every later step in the job just
reads normal environment variables. Details and the file format are in
[`github-env/README.md`](github-env/README.md).

Committed JSON holds non-secret values only. It lists secret *names* and whether they are
required; values come from GitHub. The validator fails the build if a secret value is ever
committed into a definition file.

## What gets verified

| Source in GitHub | Example | How you see it landed |
| --- | --- | --- |
| `github-env/<env>/env.json` | `APP_ENV`, `API_BASE_URL`, `FEATURE_FLAG_*` | env banner colour, promo pricing, review stars |
| Repository / environment variable | any name matching a JSON key | overrides the JSON value, origin shown in the report |
| Repository secret | `STORE_API_KEY` | presence + SHA-256 fingerprint only |
| Environment secret | `PAYMENT_GATEWAY_SECRET`, `ANALYTICS_TOKEN` | checkout succeeds and returns a fingerprint |
| GitHub context | `BUILD_SHA` (`github.sha`) | footer + `dist/build-info.json` |
| `$GITHUB_ENV` | everything provisioned | later steps read it with no extra wiring |

Secret values never reach the browser or the logs. The report shows length plus the first
8 hex chars of the SHA-256 hash, enough to confirm *which* secret arrived without
disclosing it. Give each environment a different secret value and the differing
fingerprints are your proof that environment scoping works.

## Pushing the JSON into GitHub Environment variables

`provision-env.js` injects values into a running job. `sync-github-env.js` goes the other
direction: it writes the `variables` block into **Settings → Environments → \<name\> →
Variables**, so the GitHub UI mirrors the committed file. `sync-env-vars.yml` runs it.

| Trigger | Behaviour |
| --- | --- |
| PR into `dev`/`stage`/`prod` touching `github-env/**` | dry run, prints the create/update plan, changes nothing |
| Merge/push to `dev`/`stage`/`prod` | applies the plan, reads the values back to verify |
| Manual dispatch | pick an environment, optional `prune` |

The environment name comes from `githubEnvironment` in the JSON, never from the branch
name, and the script fails with the list of existing environments if it does not match.
That avoids silently creating a stray environment.

One setup step is required: **the built-in `GITHUB_TOKEN` cannot write environment
variables.** Create a PAT and add it as a repository secret named `ENV_SYNC_TOKEN`.

- Fine-grained: repository permission **Environments — read and write** (this is the one
  that governs environment variables; the separate "Variables" permission only covers
  repo/org-level variables).
- Classic: `repo` scope.

Per [GitHub's variables API docs](https://docs.github.com/en/rest/actions/variables), the
endpoints used are `GET/POST /repos/{owner}/{repo}/environments/{env}/variables` and
`PATCH`/`DELETE` on `.../variables/{name}`.

Local equivalents:

```cmd
set ENV_SYNC_TOKEN=ghp_yourtoken
npm run sync:plan -- --env dev     :: dry run
npm run sync:apply -- --env dev    :: write it
```

Without a token, `sync:plan` still prints an offline plan from the JSON, which is what
happens on pull requests from forks.

## GitHub setup

You already created the three environments. Confirm they are named `dev`, `stage` and
`prod`; if yours differ, update `githubEnvironment` in the three `env.json` files and the
`options` / `matrix` lists in the workflows.

Per environment (**Settings → Environments → \<name\> → Add secret**):

- `PAYMENT_GATEWAY_SECRET` — required in all three
- `ANALYTICS_TOKEN` — optional in dev/stage, **required** in prod

Repository-wide (**Settings → Secrets and variables → Actions → Secrets**):

- `STORE_API_KEY`

Use a different value per environment. Any non-empty string works; these are fake
credentials.

Optional: add a repository or environment **variable** whose name matches a JSON key, e.g.
`CURRENCY=GBP` on `stage`, to watch the override show up as
`GitHub Actions vars (override)` in the report.

Then create the branches and push:

```cmd
git checkout -b dev  && git push -u origin dev
git checkout -b stage && git push -u origin stage
git checkout -b prod  && git push -u origin prod
```

## Workflows

`.github/workflows/ci.yml` — triggered by pushes to `dev`, `stage`, `prod` (and `main`,
which falls back to the dev definition).

- `resolve` validates every `env.json` and maps the branch to an environment. It reads no
  secrets, so it needs no environment binding and can hand the name to the next job.
- `provision` binds `environment:` to the resolved GitHub Environment, provisions from the
  JSON, verifies, builds, smoke tests, boots the server and curls
  `/api/health`, `/api/config`, `/api/env-report`, then uploads `build-info.json`.
- `negative-check` runs provisioning for `prod` with **no** secrets bound and fails if it
  succeeds. Without this you cannot tell a working gate from a no-op.

`.github/workflows/env-provisioning.yml` — manual dispatch with an environment picker and
a strict mode, for checking one environment without pushing.

`.github/workflows/all-environments.yml` — manual or weekly, matrixes all three folders so
you can compare them in one job summary. The schedule catches a secret that was rotated or
deleted after the fact.

Note on protection rules: a job bound to an environment with required reviewers waits for
approval, so the `prod` leg will pause until you approve it.

## Run it locally

```cmd
set STORE_API_KEY=local-store-key
set PAYMENT_GATEWAY_SECRET=local-pay-secret
set ANALYTICS_TOKEN=local-analytics
npm run provision:dev
npm run dev
```

Open http://localhost:3000. The `Env diagnostics` section on the page is the live
provisioning report.

| Command | Purpose |
| --- | --- |
| `npm run provision:dev` | provision dev (or `:stage` / `:prod`) and write `.env` |
| `npm run provision` | provision whatever the current git branch maps to |
| `npm run validate:env-defs` | lint every `github-env/*/env.json` |
| `npm run sync:plan -- --env dev` | show what would change in the GitHub Environment |
| `npm run sync:apply -- --env dev` | write the JSON's variables into GitHub |
| `npm run check:env` | table of every variable, exits 1 if a required one is missing |
| `npm run smoke` | 21 assertions that the API reflects the provisioned config |
| `npm run build` | write `dist/build-info.json` from the current env |

`npm run dev` uses Node's built-in `--env-file`, so no dotenv package is needed
(Node 20.6+).

## API

| Route | Purpose |
| --- | --- |
| `GET /api/health` | `ok` or `misconfigured` plus the list of missing variables |
| `GET /api/config` | non-secret config handed to the browser |
| `GET /api/env-report` | full provisioning report, secrets masked |
| `GET /api/products` | catalog; pricing and ratings follow the feature flags |
| `POST /api/checkout` | returns 503 unless both payment secrets are provisioned |

## Layout

```
github-env/<env>/env.json    per-environment provisioning definition
src/config.js                env schema, validation, masking, fingerprints
src/server.js                zero-dependency HTTP server + API
src/products.js              catalog
public/                      storefront UI and the diagnostics table
src/env-defs.js              shared folder discovery + branch -> environment mapping
scripts/provision-env.js     resolves a folder, merges vars/secrets, fills $GITHUB_ENV
scripts/sync-github-env.js   writes the JSON's variables into the GitHub Environment
scripts/validate-env-defs.js lints the JSON definitions, blocks committed credentials
scripts/check-env.js         verification gate + job summary writer
scripts/smoke-test.js        end-to-end assertions
scripts/build-info.js        bakes config into dist/build-info.json
```
