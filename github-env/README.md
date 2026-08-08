# github-env

One folder per environment. Each folder holds an `env.json` that declares how that
environment is provisioned. The folder name, the branch and the GitHub Environment are
kept in sync by `scripts/validate-env-defs.js`.

```
github-env/
  dev/env.json     branch dev    -> GitHub Environment "dev"
  stage/env.json   branch stage  -> GitHub Environment "stage"
  prod/env.json    branch prod   -> GitHub Environment "prod"
```

## File format

```jsonc
{
  "name": "dev",                    // must equal the folder name
  "branch": "dev",                  // string or array of strings
  "githubEnvironment": "dev",       // name under Settings > Environments
  "variables": {                    // committed, non-secret, string values only
    "APP_ENV": "development"
  },
  "secrets": [                      // names only, never values
    { "name": "STORE_API_KEY", "required": true, "scope": "repository" }
  ]
}
```

Rules the validator enforces:

- `variables` values must be strings, so they survive the trip through the shell.
- A variable named in `ENV_SCHEMA` as a secret can never appear in `variables`.
- A `secrets` entry with a `value` key is rejected. Secret values live in GitHub only.
- Every variable and secret marked `required` in `src/config.js` must be listed.
- Two folders cannot claim the same branch.
- A value shaped like a real credential (AWS key ID, GitHub token, private key, JWT,
  high-entropy string under a credential-ish name) is a hard error. Obvious placeholders
  pass, and a credential-sounding *name* is only a warning.

## These variables are not secret

Anything in `variables` is committed in plain text and synced to GitHub Environment
**variables**, which any workflow run can print. Never put a real credential here, even
one that "only" works in dev. Put the name in `secrets` and the value in GitHub.

## Value precedence

```
github-env/<env>/env.json   (committed baseline)
        ↓ overridden by
GitHub Actions vars          (repository or environment variables, same name)
        ↓ overridden by
values already in the process env  (e.g. a step-level env: block)
```

So the JSON is the default, and a GitHub variable of the same name wins without a code
change. Handy when you need to flip a flag in one environment without a commit.

## Adding an environment

1. `mkdir github-env/<name>` and add an `env.json` following the format above.
2. Create the matching environment under **Settings → Environments** and add its secrets.
3. Add the branch to the `on.push.branches` list in `.github/workflows/ci.yml`, and to the
   `options` / `matrix` lists in the other two workflows.
4. Run `npm run validate:env-defs`.

## Local use

```cmd
set STORE_API_KEY=local-store-key
set PAYMENT_GATEWAY_SECRET=local-pay-secret
set ANALYTICS_TOKEN=local-analytics
npm run provision:dev
npm run dev
```

`provision:dev` writes a `.env` from `github-env/dev/env.json`, taking secret values from
your shell. The JSON never holds a secret, so `.env` is the only file that does and it is
gitignored.
