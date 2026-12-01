// Shared environments: one image recipe used by several projects (see docs/environments.md).
//
// An environment is a host-only file $PIS_HOME/environments/<name>/environment.json holding the
// image recipe (apt packages, extraInstructions, Pi extensions) and the owner project IDs.
// Projects opt in with "environment": "<name>". Owners may propose apt packages for the whole
// environment (host approval as usual); followers cannot.
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { ID_PATTERN, NETWORK_PATTERN, validateImage } from './config.js';
import { DEFAULT_EXTENSIONS, extensionManifest } from './extensions.js';
import { assert, privateDir, readJson, writeJson } from './util.js';

export const ENVIRONMENT_PATTERN = NETWORK_PATTERN;
const KEYS = ['$comment', 'version', 'name', 'owners', 'messages', 'image', 'extensions'];
const COMMENT =
  'Shared pis environment. Edit with pis --env-edit NAME. image/extensions apply to every project using it; owners may request apt packages for all of them.';

export function environmentName(name) {
  assert(
    typeof name === 'string' && ENVIRONMENT_PATTERN.test(name),
    'Environment names use lowercase letters, digits and dashes (max 32 characters).',
  );
  return name;
}

export function environmentsDir(store) {
  return path.join(store.root, 'environments');
}

export function environmentDir(store, name) {
  return path.join(environmentsDir(store), environmentName(name));
}

function environmentFile(store, name) {
  return path.join(environmentDir(store, name), 'environment.json');
}

export function validateEnvironment(env, name) {
  assert(
    env !== null && typeof env === 'object' && !Array.isArray(env),
    'Environment must be a JSON object.',
  );
  const unknown = Object.keys(env).filter((key) => !KEYS.includes(key));
  assert(!unknown.length, `Unknown environment field: ${unknown[0]}`);
  assert(env.version === 1, 'Unsupported environment version (expected 1).');
  environmentName(env.name);
  assert(name === undefined || env.name === name, 'Do not rename an environment by editing it.');
  assert(
    Array.isArray(env.owners) &&
      env.owners.every((id) => typeof id === 'string' && ID_PATTERN.test(id)) &&
      new Set(env.owners).size === env.owners.length,
    'owners must be a list of distinct project IDs.',
  );
  assert(
    ['all', 'owners'].includes(env.messages),
    'messages must be "all" (any peer in the message network) or "owners" (followers only reach owners).',
  );
  validateImage(env.image, 'image');
  extensionManifest(env.extensions);
  return env;
}

export function completeEnvironment(env) {
  return {
    $comment: COMMENT,
    version: 1,
    owners: [],
    messages: 'all',
    ...env,
    image: { packages: [], extraInstructions: [], ...env.image },
    extensions: env.extensions ?? DEFAULT_EXTENSIONS,
  };
}

export function readEnvironment(store, name) {
  const file = environmentFile(store, name);
  assert(fs.existsSync(file), `Unknown environment: ${name}. Create it with pis --env-new ${name}.`);
  return validateEnvironment(completeEnvironment(readJson(file)), name);
}

export function listEnvironments(store) {
  const dir = environmentsDir(store);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && ENVIRONMENT_PATTERN.test(entry.name))
    .filter((entry) => fs.existsSync(environmentFile(store, entry.name)))
    .map((entry) => readEnvironment(store, entry.name))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function write(store, env) {
  privateDir(environmentsDir(store));
  privateDir(environmentDir(store, env.name));
  writeJson(environmentFile(store, env.name), env);
}

/** New environment; the recipe is copied from a project when given (its owner). */
export async function createEnvironment(store, name, { from } = {}) {
  environmentName(name);
  return store.lock(async () => {
    assert(!fs.existsSync(environmentFile(store, name)), `Environment ${name} already exists.`);
    const env = completeEnvironment({
      name,
      owners: from ? [from.id] : [],
      image: structuredClone(from?.image ?? { packages: ['build-essential', 'python3'] }),
      extensions: structuredClone(from?.extensions ?? DEFAULT_EXTENSIONS),
    });
    validateEnvironment(env, name);
    write(store, env);
    return env;
  });
}

/** Save under the registry lock, refusing if the file changed since `original` was read. */
export async function saveEnvironment(store, updated, original) {
  return store.lock(async () => {
    const current = readEnvironment(store, original.name);
    assert(
      isDeepStrictEqual(current, original),
      'Environment changed meanwhile. Nothing was saved; reopen and merge your changes.',
    );
    const env = validateEnvironment(completeEnvironment(updated), original.name);
    // Newly added owners must exist; a forgotten former owner does not block other edits.
    for (const id of env.owners.filter((owner) => !original.owners.includes(owner)))
      assert(fs.existsSync(store.configPath(id)), `Unknown owner project: ${id}`);
    write(store, env);
    return env;
  });
}

export function environmentRole(env, id) {
  return env.owners.includes(id) ? 'owner' : 'follower';
}

/** Projects (validated configs) using the environment. */
export function environmentProjects(projects, name) {
  return projects.filter((project) => project.environment === name);
}

/**
 * The configuration a launch/build actually uses. Without an environment it is the project
 * configuration itself. With one, image and extensions come from the environment; the project's
 * own sections stay saved but unused. Managed updates are not environment-aware yet.
 */
export function resolveEnvironment(store, config) {
  if (!config.environment) return { config, environment: undefined, role: undefined };
  const environment = readEnvironment(store, config.environment);
  return {
    config: {
      ...config,
      image: structuredClone(environment.image),
      extensions: structuredClone(environment.extensions),
    },
    environment,
    role: environmentRole(environment, config.id),
  };
}

/** Add approved packages to the environment (stale-checked like project saves). */
export async function addEnvironmentPackages(store, original, packages) {
  const added = packages.filter((pkg) => !original.image.packages.includes(pkg));
  return saveEnvironment(
    store,
    { ...original, image: { ...original.image, packages: [...original.image.packages, ...added] } },
    original,
  );
}
