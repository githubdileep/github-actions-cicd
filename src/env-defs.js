/**
 * Shared loader for the github-env/<name>/env.json definitions.
 * Used by scripts/provision-env.js and scripts/sync-github-env.js so the
 * branch -> environment mapping is implemented exactly once.
 */
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execSync } from 'node:child_process';

export const ENV_ROOT = fileURLToPath(new URL('../github-env/', import.meta.url));

export class EnvDefError extends Error {
  constructor(message, hint) {
    super(message);
    this.hint = hint;
  }
}

export function loadDefinitions() {
  if (!existsSync(ENV_ROOT)) throw new EnvDefError(`missing github-env/ folder at ${ENV_ROOT}`);

  const defs = [];
  for (const dir of readdirSync(ENV_ROOT, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const file = join(ENV_ROOT, dir.name, 'env.json');
    if (!existsSync(file)) continue;

    let json;
    try {
      json = JSON.parse(readFileSync(file, 'utf8'));
    } catch (err) {
      throw new EnvDefError(`${dir.name}/env.json is not valid JSON: ${err.message}`);
    }

    for (const key of ['name', 'branch', 'githubEnvironment', 'variables', 'secrets']) {
      if (json[key] === undefined) {
        throw new EnvDefError(`${dir.name}/env.json is missing required key "${key}"`);
      }
    }
    if (json.name !== dir.name) {
      throw new EnvDefError(`${dir.name}/env.json declares name "${json.name}" but lives in folder "${dir.name}"`);
    }
    if (typeof json.variables !== 'object' || Array.isArray(json.variables)) {
      throw new EnvDefError(`${dir.name}/env.json "variables" must be an object`);
    }
    if (!Array.isArray(json.secrets)) {
      throw new EnvDefError(`${dir.name}/env.json "secrets" must be an array`);
    }

    defs.push({ ...json, dir: dir.name, file });
  }

  if (!defs.length) throw new EnvDefError('no github-env/<name>/env.json files found');
  return defs;
}

export function branchesOf(def) {
  return Array.isArray(def.branch) ? def.branch : [def.branch];
}

export function currentBranch(explicit) {
  if (explicit) return explicit;
  if (process.env.GITHUB_HEAD_REF) return process.env.GITHUB_HEAD_REF; // pull_request
  if (process.env.GITHUB_REF_NAME) return process.env.GITHUB_REF_NAME;
  try {
    return execSync('git rev-parse --abbrev-ref HEAD', {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return undefined;
  }
}

/**
 * @param {object[]} defs
 * @param {{env?: string, branch?: string}} opts
 */
export function resolveTarget(defs, opts = {}) {
  const explicit = opts.env ?? process.env.ENV_TARGET;
  if (explicit) {
    const found = defs.find((d) => d.name === explicit);
    if (!found) {
      throw new EnvDefError(`unknown environment "${explicit}"`, `Available: ${defs.map((d) => d.name).join(', ')}`);
    }
    return { def: found, via: `--env ${explicit}` };
  }

  const branch = currentBranch(opts.branch);
  if (!branch) {
    throw new EnvDefError('could not determine the target environment', 'Pass --env <name> or --branch <name>.');
  }

  const found = defs.find((d) => branchesOf(d).includes(branch));
  if (!found) {
    throw new EnvDefError(
      `branch "${branch}" is not mapped to any environment`,
      `Mapped branches: ${defs.map((d) => `${branchesOf(d).join('|')} -> ${d.name}`).join(', ')}`
    );
  }
  return { def: found, via: `branch "${branch}"` };
}
