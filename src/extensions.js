import { assert } from './util.js';

export const IMAGE_AGENT_DIR = '/opt/pis/agent';
// Defaults in the order pis introduced them. A project records how many rounds it has seen
// (extensionDefaults); newer rounds are added once to its list, so a removed one stays removed.
export const DEFAULT_EXTENSION_ROUNDS = [
  ['npm:pi-web-access@0.40.0', 'npm:pi-subagents@0.88.1'],
  ['npm:pi-codex-tools@0.4.5'],
];
export const EXTENSION_DEFAULTS = DEFAULT_EXTENSION_ROUNDS.length;
export const DEFAULT_EXTENSIONS = DEFAULT_EXTENSION_ROUNDS.flat();

/** Defaults introduced after round `seen` (missing = 1) that the list does not name yet. */
export function newDefaultExtensions(sources, seen = 1) {
  if (seen === false || !sources.length) return []; // an explicit [] means no extensions
  const names = new Set(extensionManifest(sources).map((entry) => entry.name));
  return DEFAULT_EXTENSION_ROUNDS.slice(seen)
    .flat()
    .filter((source) => !names.has(extensionSource(source).name));
}

export function extensionSource(source) {
  assert(typeof source === 'string', 'Extension sources must be strings.');
  const match =
    /^npm:((?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*)(?:@([A-Za-z0-9][A-Za-z0-9.+_-]*))?$/.exec(
      source,
    );
  assert(
    match && match[1].length <= 214,
    'Invalid extension source. Use npm:<package>[@version-or-tag]; local paths, URLs, and git sources are not supported yet.',
  );
  return {
    source,
    name: match[1],
    version: match[2],
    path: `${IMAGE_AGENT_DIR}/npm/node_modules/${match[1]}`,
  };
}

export function extensionManifest(sources = DEFAULT_EXTENSIONS) {
  assert(Array.isArray(sources), 'extensions must be an array of install sources.');
  const entries = sources.map(extensionSource);
  assert(
    new Set(entries.map((entry) => entry.name)).size === entries.length,
    'Duplicate extension package (including different versions).',
  );
  return entries;
}

// Explicit opt-in only: retain custom sources/order and pins, add missing defaults.
export function withDefaultExtensions(sources) {
  const names = new Set(extensionManifest(sources).map((entry) => entry.name));
  return [
    ...sources,
    ...DEFAULT_EXTENSIONS.filter((source) => !names.has(extensionSource(source).name)),
  ];
}

export function shellQuote(value) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}
