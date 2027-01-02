import path from 'node:path';
import os from 'node:os';
import { assert, directory, within, overlap } from './util.js';
import { DEFAULT_PROXY } from './proxy.js';
import { validateBergetModelSettings } from './berget-models.js';
import { DEFAULT_EXTENSIONS, EXTENSION_DEFAULTS, extensionManifest } from './extensions.js';
import { HINTS, SCHEMA_REFERENCE } from './config-schema.js';
import { validatePublishTargets } from './host-publish.js';
import { parsePorts } from './ports.js';
import { validateRemoteTargets } from './remote-run.js';
import { parseAgents, SESSION_BACKENDS } from './sessions.js';

export const ID_PATTERN = /^[a-z0-9]{5}$/;
export const NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
export const NETWORK_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const SLOT_PATTERN = /^[a-z0-9][a-z0-9-]{0,15}$/;
// "update" would collide with update-probe container names (pis-<id>-update-*).
export const RESERVED_SLOTS = ['main', 'update'];
// Projects without a network get this private one (main agent + its slots only).
export const SLOT_NETWORK_PREFIX = 'slots-';
const RESERVED = [
  '/etc',
  '/usr',
  '/bin',
  '/sbin',
  '/lib',
  '/lib64',
  '/proc',
  '/sys',
  '/dev',
  '/run',
  '/root',
  '/pis',
  '/opt/pis',
];

function object(value, keys, label) {
  assert(
    value && typeof value === 'object' && !Array.isArray(value),
    `${label} must be an object.`,
  );
  for (const key of Object.keys(value))
    assert(keys.includes(key), `Unknown field: ${label}.${key}`);
}
/** Agent slots: extra agents in the same project folder (see docs/slots.md). */
export function validateSlots(slots) {
  object(slots, Object.keys(slots), 'slots');
  for (const [name, slot] of Object.entries(slots)) {
    assert(
      SLOT_PATTERN.test(name) && !RESERVED_SLOTS.includes(name),
      `Invalid slot name "${name.slice(0, 40)}": lowercase letters, digits and dashes, max 16, not "main" or "update".`,
    );
    object(slot, ['role', 'write', 'agent', 'ports', 'worktree'], `slots.${name}`);
    if (slot.worktree !== undefined)
      assert(typeof slot.worktree === 'boolean', `slots.${name}.worktree must be true or false.`);
    if (slot.ports !== undefined) parsePorts(slot.ports, `slots.${name}.ports`);
    if (slot.role !== undefined)
      assert(
        typeof slot.role === 'string' && slot.role.length <= 2000,
        `slots.${name}.role must be text (max 2000 characters).`,
      );
    if (slot.agent !== undefined)
      assert(['pi', 'claude'].includes(slot.agent), `slots.${name}.agent must be "pi" or "claude".`);
    if (slot.write !== undefined) {
      strings(slot.write, `slots.${name}.write`);
      for (const item of slot.write) {
        const normal = path.posix.normalize(item);
        assert(
          !path.isAbsolute(item) &&
            normal === item.replace(/\/$/, '') &&
            normal !== '.' &&
            !normal.startsWith('..') &&
            normal.split('/')[0] !== '.git',
          `slots.${name}.write entries must be folders inside the project, relative and normalized, not .git: ${item.slice(0, 80)}`,
        );
      }
    }
  }
}

function strings(value, label) {
  assert(
    Array.isArray(value) && value.every((item) => typeof item === 'string' && item.length > 0),
    `${label} must be an array of nonempty strings.`,
  );
  assert(new Set(value).size === value.length, `${label} contains duplicates.`);
}

export function safeMount(source, { home = os.homedir(), storage }) {
  assert(
    !/[\n\r,:]/.test(source),
    `Mount paths cannot contain commas, colons, or newlines: ${source}`,
  );
  assert(path.normalize(source) === source, `Mount path must be normalized: ${source}`);
  assert(
    !within(source, home),
    `Refusing to share the entire home directory or an ancestor: ${source}`,
  );
  assert(
    !['/', '/home', '/tmp', '/var', '/opt', '/mnt', '/media'].includes(source),
    `Mount is too broad: ${source}`,
  );
  for (const reserved of RESERVED)
    assert(
      !overlap(source, reserved),
      `Mount conflicts with reserved container path ${reserved}: ${source}`,
    );
  if (storage)
    assert(!overlap(source, storage), `Mount must not expose or overlap pis storage: ${source}`);
}

/** Image recipe section shared by projects and environments. */
export function validateImage(image, label = 'image') {
  object(image, ['packages', 'extraInstructions'], label);
  strings(image.packages, `${label}.packages`);
  for (const pkg of image.packages)
    assert(
      /^[a-z0-9][a-z0-9+.-]*(?::[a-z0-9]+)?(?:=[a-zA-Z0-9.+:~_-]+)?$/.test(pkg),
      `Invalid apt package: ${pkg}`,
    );
  strings(image.extraInstructions, `${label}.extraInstructions`);
  for (const instruction of image.extraInstructions) {
    assert(
      !/[\n\r]/.test(instruction) && /^RUN\s+\S/.test(instruction) && !/\\\s*$/.test(instruction),
      'extraInstructions supports single-line RUN instructions only (no trailing continuation).',
    );
    assert(
      !/^RUN\s+--mount\b/.test(instruction),
      'Build mounts are not supported in extraInstructions.',
    );
  }
  return image;
}

export function validate(config, { storage, home = os.homedir(), identity, paths = true } = {}) {
  object(
    config,
    [
      '$schema',
      'version',
      'id',
      'name',
      'root',
      'agent',
      'claudeDisableAttribution',
      'claudeModel',
      'hostGitIdentity',
      'keepGoing',
      'shadowStatsAccess',
      'wait',
      'extensionDefaults',
      'codexCompactTokens',
      'sharedTools',
      'publish',
      'ports',
      'remote',
      'autostart',
      'sessions',
      'slots',
      'environment',
      'network',
      'networkPush',
      'networkWake',
      'image',
      'mounts',
      'credentials',
      'extensions',
      'updates',
      'examples',
      'hints',
    ],
    'project',
  );
  if (config.$schema !== undefined)
    assert(config.$schema === SCHEMA_REFERENCE, `Use ${SCHEMA_REFERENCE} for $schema.`);
  extensionManifest(config.extensions);
  object(config.updates, ['enabled', 'includePinnedExtensions', 'piMinor'], 'updates');
  assert(
    config.updates.piMinor === undefined || typeof config.updates.piMinor === 'boolean',
    'updates.piMinor must be true or false.',
  );
  assert(
    typeof config.updates.enabled === 'boolean' &&
      typeof config.updates.includePinnedExtensions === 'boolean',
    'updates.enabled and updates.includePinnedExtensions must be booleans.',
  );
  if (config.hints !== undefined) {
    object(config.hints, Object.keys(HINTS), 'hints');
    assert(
      Object.values(config.hints).every((value) => typeof value === 'string'),
      'hints must contain strings.',
    );
  }
  assert(config.version === 1, 'Unsupported configuration version (expected 1).');
  assert(['pi', 'claude'].includes(config.agent), 'agent must be pi or claude.');
  if (config.claudeModel !== undefined)
    assert(
      typeof config.claudeModel === 'string' && /^[A-Za-z0-9][A-Za-z0-9._[\]-]{0,63}$/.test(config.claudeModel),
      'claudeModel must be a Claude model alias or ID such as "opus", "sonnet" or "claude-opus-5-5" ("default" leaves the choice to Claude Code).',
    );
  if (config.claudeDisableAttribution !== undefined)
    assert(
      typeof config.claudeDisableAttribution === 'boolean',
      'claudeDisableAttribution must be true or false.',
    );
  if (config.environment !== undefined)
    assert(
      typeof config.environment === 'string' && NETWORK_PATTERN.test(config.environment),
      'environment must be a lowercase name of letters, digits and dashes (max 32 characters).',
    );
  if (config.hostGitIdentity !== undefined)
    assert(typeof config.hostGitIdentity === 'boolean', 'hostGitIdentity must be true or false.');
  if (config.publish !== undefined) validatePublishTargets(config.publish);
  if (config.ports !== undefined) parsePorts(config.ports, 'ports');
  if (config.remote !== undefined) validateRemoteTargets(config.remote);
  if (config.autostart !== undefined) parseAgents(config.autostart, 'autostart');
  if (config.sessions !== undefined)
    assert(SESSION_BACKENDS.includes(config.sessions), 'sessions must be "auto", "dtach", "tmux" or "matmux".');
  // Main agent and slots may run at the same time, so one host port belongs to one of them.
  if (config.slots && typeof config.slots === 'object') {
    const owners = new Map();
    for (const [who, list] of [
      ['main', config.ports],
      ...Object.entries(config.slots).map(([name, slot]) => [`slot ${name}`, slot?.ports]),
    ])
      if (Array.isArray(list))
        for (const { host } of parsePorts(list)) {
          assert(!owners.has(host), `Host port ${host} is used by both ${owners.get(host)} and ${who}.`);
          owners.set(host, who);
        }
  }
  if (config.sharedTools !== undefined)
    assert(typeof config.sharedTools === 'boolean', 'sharedTools must be true or false.');
  // Shared registry: only pism implements the shadow_stats tool.
  if (config.shadowStatsAccess !== undefined)
    assert(typeof config.shadowStatsAccess === 'boolean', 'shadowStatsAccess must be true or false.');
  if (config.keepGoing !== undefined)
    assert(typeof config.keepGoing === 'boolean', 'keepGoing must be true or false.');
  if (config.extensionDefaults !== undefined)
    assert(
      config.extensionDefaults === false ||
        (Number.isInteger(config.extensionDefaults) &&
          config.extensionDefaults >= 1 &&
          config.extensionDefaults <= EXTENSION_DEFAULTS),
      `extensionDefaults must be false (never add new default extensions) or 1-${EXTENSION_DEFAULTS}.`,
    );
  if (config.codexCompactTokens !== undefined)
    assert(
      config.codexCompactTokens === false ||
        (Number.isSafeInteger(config.codexCompactTokens) &&
          config.codexCompactTokens >= 20_000 &&
          config.codexCompactTokens <= 2_000_000),
      'codexCompactTokens must be a token count 20000-2000000 (compact before it) or false (Pi\'s own limit); leave it out to compact just below each model\'s price limit.',
    );
  if (config.wait !== undefined)
    assert(typeof config.wait === 'boolean', 'wait must be true or false.');
  if (config.networkPush !== undefined)
    assert(typeof config.networkPush === 'boolean', 'networkPush must be true or false.');
  if (config.networkWake !== undefined)
    assert(typeof config.networkWake === 'boolean', 'networkWake must be true or false.');
  if (config.network !== undefined) {
    assert(
      typeof config.network === 'string' && NETWORK_PATTERN.test(config.network),
      'network must be a lowercase name of letters, digits and dashes (max 32 characters).',
    );
    assert(
      !config.network.startsWith(SLOT_NETWORK_PREFIX),
      `network names starting with ${SLOT_NETWORK_PREFIX} are reserved for agent slots.`,
    );
  }
  if (config.slots !== undefined) validateSlots(config.slots);
  assert(
    typeof config.id === 'string' && ID_PATTERN.test(config.id),
    'Project id must be five lowercase letters/digits.',
  );
  if (config.name !== undefined)
    assert(
      typeof config.name === 'string' && NAME_PATTERN.test(config.name),
      'Invalid project name (use letters, digits, dot, underscore, or dash; max 64 characters).',
    );
  assert(
    typeof config.root === 'string' && path.isAbsolute(config.root),
    'root must be an absolute path.',
  );
  if (identity) {
    assert(
      config.id === identity.id && config.root === identity.root,
      'Do not edit id or root; use pis --relocate to change the root.',
    );
  }
  validateImage(config.image);
  object(config.credentials, ['env', 'proxy'], 'credentials');
  strings(config.credentials.env, 'credentials.env');
  assert(
    config.credentials.env.length === 0,
    'Direct credential forwarding is no longer supported. Set credentials.env to [] and configure credentials.proxy (for OpenAI: provider=openai after pis --login openai). Real keys must stay on the host.',
  );
  if (config.credentials.proxy !== undefined) {
    const proxy = config.credentials.proxy;
    assert(
      !Object.hasOwn(proxy || {}, 'keyEnv'),
      'Remove keyEnv from credentials.proxy; environment API keys are no longer supported. Run pis --login PROVIDER and select its provider. Edit the host project.json directly if pis --edit cannot open this legacy configuration.',
    );
    object(
      proxy,
      [
        'provider',
        'profile',
        'models',
        'maxRequests',
        'maxConcurrent',
        'discoverModels',
        'modelOverrides',
      ],
      'credentials.proxy',
    );
    assert(
      ['openai', 'openai-codex', 'berget', 'mistral', 'anthropic', 'custom', 'ollama'].includes(
        proxy.provider,
      ),
      'Proxy provider must be openai, berget, mistral, anthropic, custom, ollama or openai-codex.',
    );
    assert(
      proxy.profile === undefined ||
        (proxy.provider !== 'openai-codex' && proxy.profile === proxy.provider),
      'Profile must match the host provider (openai, berget, mistral, anthropic, custom or ollama).',
    );

    assert(
      config.credentials.env.length === 0,
      'Proxy mode requires credentials.env to be empty; never forward real credentials alongside the proxy.',
    );
    validateBergetModelSettings(proxy);
    if (proxy.models !== undefined) strings(proxy.models, 'credentials.proxy.models');
    if (proxy.maxRequests !== undefined)
      assert(
        Number.isInteger(proxy.maxRequests) &&
          proxy.maxRequests >= 1 &&
          proxy.maxRequests <= 100_000,
        'proxy.maxRequests must be an integer between 1 and 100000.',
      );
    if (proxy.maxConcurrent !== undefined)
      assert(
        Number.isInteger(proxy.maxConcurrent) &&
          proxy.maxConcurrent >= 1 &&
          proxy.maxConcurrent <= 64,
        'proxy.maxConcurrent must be an integer between 1 and 64.',
      );
  }
  assert(Array.isArray(config.mounts), 'mounts must be an array.');
  const sources = [config.root];
  for (const mount of config.mounts) {
    object(mount, ['source', 'access'], 'mount');
    assert(
      typeof mount.source === 'string' && path.isAbsolute(mount.source),
      'mount.source must be an absolute path.',
    );
    assert(
      mount.access === undefined || ['read-only', 'read-write'].includes(mount.access),
      `Invalid mount access: ${mount.access}`,
    );
    sources.push(mount.source);
  }
  for (const source of sources) {
    safeMount(source, { storage, home });
    if (paths)
      assert(
        directory(source) === source,
        `Mount must use its canonical path (resolve symlinks): ${source}`,
      );
  }
  for (let i = 0; i < sources.length; i++) {
    for (let j = i + 1; j < sources.length; j++)
      assert(!overlap(sources[i], sources[j]), `Mounts overlap: ${sources[i]} and ${sources[j]}`);
  }
  if (config.examples !== undefined) {
    object(
      config.examples,
      ['mounts', 'extraInstructions', 'credentials', 'extensions', 'network', 'networkPush', 'networkWake', 'publish', 'ports'],
      'examples',
    );
    if (config.examples.network !== undefined)
      assert(
        typeof config.examples.network === 'string' &&
          NETWORK_PATTERN.test(config.examples.network),
        'examples.network must be a valid network name.',
      );
    if (config.examples.extensions !== undefined) extensionManifest(config.examples.extensions);
    if (config.examples.publish !== undefined) validatePublishTargets(config.examples.publish);
    if (config.examples.ports !== undefined) parsePorts(config.examples.ports, 'examples.ports');
    if (config.examples.credentials !== undefined) {
      object(
        config.examples.credentials,
        ['openai', 'berget', 'mistral', 'anthropic', 'ollama', 'codex', 'direct'],
        'examples.credentials',
      );
      // Credential examples are inert JSON objects, not active credential modes.
      for (const entry of Object.values(config.examples.credentials))
        object(entry, ['env', 'proxy'], 'credential example');
    }
    if (config.examples.mounts !== undefined) {
      assert(Array.isArray(config.examples.mounts), 'examples.mounts must be an array.');
      for (const mount of config.examples.mounts) {
        object(mount, ['source', 'access'], 'example mount');
        assert(typeof mount.source === 'string', 'Example mount source must be a string.');
        assert(
          mount.access === undefined || ['read-only', 'read-write'].includes(mount.access),
          'Invalid example mount access.',
        );
      }
    }
    if (config.examples.extraInstructions !== undefined)
      strings(config.examples.extraInstructions, 'examples.extraInstructions');
  }
  return config;
}

export function completeConfig(input) {
  const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
  if (!record(input)) return input;
  const config = structuredClone(input);
  if (config.extensions === undefined && config.extensionDefaults === undefined)
    config.extensionDefaults = EXTENSION_DEFAULTS;
  const fill = (target, values) => {
    if (!record(target)) return;
    for (const [key, value] of Object.entries(values))
      if (target[key] === undefined) target[key] = structuredClone(value);
  };
  fill(config, {
    $schema: SCHEMA_REFERENCE,
    version: 1,
    agent: 'pi',
    claudeDisableAttribution: true,
    claudeModel: 'opus',
    hostGitIdentity: true,
    image: {},
    mounts: [],
    credentials: { env: [], proxy: { ...DEFAULT_PROXY, models: [] } },
    extensions: DEFAULT_EXTENSIONS,
    updates: {},
    examples: {},
    hints: {},
  });
  // Forgiving mount paths: "/data/x/" and "/data//x/." mean /data/x (symlinks must still be resolved).
  if (Array.isArray(config.mounts))
    for (const mount of config.mounts)
      if (record(mount) && typeof mount.source === 'string' && path.isAbsolute(mount.source))
        mount.source = path.posix.normalize(mount.source).replace(/(.)\/+$/, '$1');
  fill(config.updates, { enabled: false, includePinnedExtensions: false });
  fill(config.image, { packages: [], extraInstructions: [] });
  fill(config.credentials, { env: [] });
  if (record(config.credentials?.proxy)) {
    const proxy = config.credentials.proxy;
    fill(proxy, { models: [], maxRequests: 1000, maxConcurrent: 4 });
  }
  fill(config.hints, HINTS);
  fill(config.examples, {
    mounts: [
      { source: path.join(os.homedir(), 'Projects/shared-library'), access: 'read-only' },
      { source: path.join(os.homedir(), 'Data/test-fixtures'), access: 'read-write' },
    ],
    extraInstructions: ['RUN npm install -g typescript'],
    extensions: ['npm:@beyona/pi-zai-usage@1.1.0'],
    network: 'team-a',
    networkPush: true,
    networkWake: false,
    ports: [5173, '8080:3000', 'lan:8000'],
    publish: {
      site: {
        from: 'dist',
        to: 'ssh://deploy@example.com/var/www/site',
        description: 'Copy to "publish" to activate; the agent may then request it',
      },
      docs: { from: 'build/docs', to: 'ssh://me@example.org:2222/~/public_html/docs', delete: true },
    },
    credentials: {},
  });
  fill(config.examples?.credentials, {
    openai: {
      env: [],
      proxy: { provider: 'openai', models: [], maxRequests: 1000, maxConcurrent: 4 },
    },
    berget: {
      env: [],
      proxy: { provider: 'berget', models: [], maxRequests: 1000, maxConcurrent: 4 },
    },
    mistral: {
      env: [],
      proxy: { provider: 'mistral', models: [], maxRequests: 1000, maxConcurrent: 4 },
    },
    anthropic: {
      env: [],
      proxy: { provider: 'anthropic', models: [], maxRequests: 1000, maxConcurrent: 4 },
    },
    ollama: {
      env: [],
      proxy: { provider: 'ollama', models: [], maxRequests: 1000, maxConcurrent: 4 },
    },
    codex: {
      env: [],
      proxy: { provider: 'openai-codex', models: [], maxRequests: 1000, maxConcurrent: 4 },
    },
  });
  return config;
}

export function defaults(id, root, name) {
  return completeConfig({
    version: 1,
    id,
    ...(name ? { name } : {}),
    root,
    image: { packages: ['build-essential', 'python3'], extraInstructions: [] },
    mounts: [],
    credentials: { env: [], proxy: { ...DEFAULT_PROXY, models: [] } },
    examples: {
      mounts: [
        { source: path.join(os.homedir(), 'Projects/shared-library'), access: 'read-only' },
        { source: path.join(os.homedir(), 'Data/test-fixtures'), access: 'read-write' },
      ],
      extraInstructions: ['RUN npm install -g typescript'],
    },
  });
}
