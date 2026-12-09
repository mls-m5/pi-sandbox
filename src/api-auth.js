import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import dns from 'node:dns/promises';
import { assert, atomicWrite, withLock } from './util.js';
import { readTerminalLine } from './terminal-input.js';

export const API_PRESETS = Object.freeze({
  openai: { url: 'https://api.openai.com/v1' },
  berget: { url: 'https://api.berget.ai/v1' },
  mistral: { url: 'https://api.mistral.ai/v1' },
  anthropic: { url: 'https://api.anthropic.com/v1' },
  custom: {},
  ollama: { url: 'http://127.0.0.1:11434/v1' },
});

export function validateApiBaseUrl(input) {
  assert(typeof input === 'string' && input.length <= 2048, 'API base URL is invalid.');
  const rawPath = input.match(/^https:\/\/[^/?#]+([^?#]*)/i)?.[1] || '';
  assert(
    !/%2f|%5c|%2e/i.test(rawPath) &&
      rawPath.split('/').every((segment) => segment !== '.' && segment !== '..'),
    'API base URL path is unsafe.',
  );
  let url;
  try {
    url = new URL(input);
  } catch {
    throw new Error('API base URL must be a valid HTTPS URL.');
  }
  assert(
    url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash,
    'API base URL must use HTTPS and contain no credentials, query, or fragment.',
  );
  assert(
    !net.isIP(url.hostname.replace(/^\[|\]$/g, '')) &&
      !/^(localhost|.*\.localhost|.*\.local)$/i.test(url.hostname),
    'API base URL must use a public DNS hostname, not an IP or local hostname.',
  );
  assert(url.port === '' || url.port === '443', 'API base URL must use the standard HTTPS port.');
  assert(
    /^\/(?:[A-Za-z0-9._~-]+\/)*v1\/?$/.test(url.pathname),
    'API base URL path must end in /v1 and contain only safe path segments.',
  );
  url.pathname = url.pathname.replace(/\/$/, '');
  return url.toString().replace(/\/$/, '');
}

export function validateOllamaBaseUrl(input) {
  assert(
    typeof input === 'string' && input.length <= 256 && !/\s/.test(input),
    'Invalid local Ollama URL.',
  );
  const match = /^http:\/\/(127\.0\.0\.1|\[::1\])(?::([1-9][0-9]{0,4}))?\/v1\/?$/.exec(input);
  assert(
    match && Number(match[2] || 80) <= 65535,
    'Ollama URL must be literal loopback HTTP (127.0.0.1 or [::1]), optional port, and /v1; no credentials or other paths.',
  );
  return new URL(input).toString().replace(/\/$/, '');
}

function publicAddress(address) {
  const version = net.isIP(address);
  if (version === 4) {
    const octets = address.split('.').map(Number);
    const value = ((octets[0] * 256 + octets[1]) * 256 + octets[2]) * 256 + octets[3];
    const blocked = [
      [0x00000000, 8],
      [0x0a000000, 8],
      [0x64400000, 10],
      [0x7f000000, 8],
      [0xa9fe0000, 16],
      [0xac100000, 12],
      [0xc0000000, 24],
      [0xc0000200, 24],
      [0xc0586300, 24],
      [0xc0a80000, 16],
      [0xc6120000, 15],
      [0xc6336400, 24],
      [0xcb007100, 24],
      [0xe0000000, 4],
      [0xf0000000, 4],
    ];
    return !blocked.some(
      ([network, bits]) =>
        Math.floor(value / 2 ** (32 - bits)) === Math.floor(network / 2 ** (32 - bits)),
    );
  }
  if (version !== 6) return false;
  const normalized = address.toLowerCase().split('%')[0];
  // Permit only global unicast 2000::/3; this excludes loopback, link-local,
  // ULA, mapped IPv4, multicast, unspecified, and other special-use ranges.
  const first = Number.parseInt(normalized.split(':')[0] || '0', 16);
  if ((first & 0xe000) !== 0x2000 || first === 0x2002) return false;
  const parts = normalized.split(':');
  if (first === 0x2001 && Number.parseInt(parts[1] || '0', 16) <= 0x01ff) return false;
  if (first === 0x2001 && Number.parseInt(parts[1] || '0', 16) === 0x0db8) return false;
  if (first === 0x3fff && (Number.parseInt(parts[1] || '0', 16) & 0xf000) === 0) return false;
  return true;
}

export async function publicHostLookup(hostname) {
  const entries = await dns.lookup(hostname, { all: true, verbatim: true });
  assert(
    entries.length > 0 && entries.every((entry) => publicAddress(entry.address)),
    'Custom API hostname resolves to a private or unsafe address.',
  );
  const pinned = entries;
  return (host, options, callback) => {
    if (typeof options === 'function') {
      callback = options;
      options = {};
    }
    if (host !== hostname) return callback(new Error('Unexpected upstream hostname.'));
    if (options?.all) return callback(null, pinned);
    const entry = pinned[0];
    callback(null, entry.address, entry.family);
  };
}

function validateModels(models) {
  assert(
    Array.isArray(models) && models.length > 0 && models.length <= 100,
    'Custom profile needs 1–100 model definitions.',
  );
  const ids = new Set();
  return models.map((model) => {
    assert(
      model && typeof model === 'object' && !Array.isArray(model),
      'Invalid custom model definition.',
    );
    const { id, contextWindow, maxTokens } = model;
    assert(
      model.input === undefined ||
        (Array.isArray(model.input) &&
          model.input.length > 0 &&
          model.input.every((item) => ['text', 'image'].includes(item)) &&
          model.input.includes('text')),
      'Invalid custom model input capabilities.',
    );
    const images = model.images ?? model.input?.includes('image') ?? false;
    const reasoning = model.reasoning ?? false;
    assert(
      typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,127}$/.test(id) && !ids.has(id),
      'Custom model IDs must be unique nonempty IDs.',
    );
    ids.add(id);
    assert(
      Number.isSafeInteger(contextWindow) && contextWindow >= 1 && contextWindow <= 10_000_000,
      `Invalid context window for ${id}.`,
    );
    assert(
      Number.isSafeInteger(maxTokens) && maxTokens >= 1 && maxTokens <= contextWindow,
      `Invalid output limit for ${id}.`,
    );
    assert(
      typeof images === 'boolean' && typeof reasoning === 'boolean',
      `Invalid capabilities for ${id}.`,
    );
    return {
      id,
      name: id,
      reasoning,
      input: images ? ['text', 'image'] : ['text'],
      contextWindow,
      maxTokens,
    };
  });
}

function profilePath(store, name) {
  assert(
    Object.hasOwn(API_PRESETS, name),
    'Unknown API-key profile. Choose openai, berget, mistral, anthropic, custom, or ollama.',
  );
  const dir = path.join(store.root, 'auth');
  fs.mkdirSync(dir, { mode: 0o700, recursive: true });
  const stat = fs.lstatSync(dir);
  assert(
    stat.isDirectory() &&
      !stat.isSymbolicLink() &&
      stat.uid === process.getuid() &&
      (stat.mode & 0o077) === 0,
    'Host auth directory must be private and owned by the current user.',
  );
  return path.join(dir, name === 'ollama' ? 'ollama-local.json' : `${name}-api-key.json`);
}

export function readApiProfile(store, name) {
  const file = profilePath(store, name);
  let fd;
  try {
    fd = fs.openSync(
      file,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw new Error('Cannot read host API-key profile.');
  }
  try {
    const stat = fs.fstatSync(fd);
    assert(
      stat.isFile() &&
        stat.nlink === 1 &&
        stat.uid === process.getuid() &&
        stat.size < 65536 &&
        (stat.mode & 0o077) === 0,
      'Host API-key profile must be a private regular file owned by the current user.',
    );
    const record = JSON.parse(fs.readFileSync(fd, 'utf8'));
    assert(
      record.version === 1 &&
        record.provider === name &&
        (name === 'ollama'
          ? record.auth === 'none' &&
            !Object.hasOwn(record, 'key') &&
            Object.keys(record).every((key) =>
              ['version', 'provider', 'url', 'auth', 'api', 'models'].includes(key),
            )
          : typeof record.key === 'string' && record.key.length >= 8 && record.key.length <= 4096),
      'Invalid host API-key profile.',
    );
    if (name === 'custom' || name === 'ollama') {
      assert(
        record.url ===
          (name === 'ollama'
            ? validateOllamaBaseUrl(record.url)
            : validateApiBaseUrl(record.url)) && record.api === 'openai-completions',
        'Invalid custom API profile.',
      );
      record.models = validateModels(record.models);
    } else assert(record.url === API_PRESETS[name].url, 'Invalid host API-key profile.');
    return record;
  } catch {
    throw new Error(
      name === 'ollama'
        ? 'Cannot read local Ollama profile (invalid or unsafe file).'
        : 'Cannot read host API-key profile (invalid or unsafe file).',
    );
  } finally {
    fs.closeSync(fd);
  }
}

export async function saveApiProfile(store, name, url, key, models) {
  const file = profilePath(store, name);
  if (name === 'custom' || name === 'ollama') {
    url = name === 'ollama' ? validateOllamaBaseUrl(url) : validateApiBaseUrl(url);
    models = validateModels(models);
  } else
    assert(
      url === API_PRESETS[name].url,
      `The ${name} preset only permits ${API_PRESETS[name].url}.`,
    );
  assert(
    name === 'ollama'
      ? key === undefined
      : typeof key === 'string' &&
          key.length >= 8 &&
          key.length <= 4096 &&
          /^[\x21-\x7e]+$/.test(key),
    name === 'ollama' ? 'Local Ollama profiles do not accept API keys.' : 'Invalid API key.',
  );
  // A Claude subscription token belongs to pis --login claude (Claude Code only), never to Pi.
  if (name === 'anthropic' && !key.startsWith('sk-ant-api')) {
    // Describe what arrived without revealing the key: its length, where the expected prefix
    // occurs and the (escaped) characters in front of it, which are not part of the key.
    const at = key.indexOf('sk-ant-');
    const detail =
      at < 0
        ? `no "sk-ant-" prefix in ${key.length} characters; it starts with a ${/^[A-Za-z0-9]/.test(key) ? 'letter/digit' : JSON.stringify(key[0])}`
        : `${key.length} characters; "${key.slice(at, at + 10)}" found at position ${at}, preceded by ${JSON.stringify(key.slice(Math.max(0, at - 12), at))}`;
    throw new Error(
      `pis --login anthropic needs an Anthropic Console API key (sk-ant-api...). Received: ${detail}. A subscription token (sk-ant-oat...) is only for pis --login claude.`,
    );
  }
  const profile = {
    version: 1,
    provider: name,
    url,
    ...(['custom', 'ollama'].includes(name) ? { api: 'openai-completions', models } : {}),
    ...(name === 'ollama' ? { auth: 'none' } : { key }),
  };
  await withLock(`${file}.lock`, async () => {
    readApiProfile(store, name); // Reject unsafe existing files before replacement.
    atomicWrite(file, `${JSON.stringify(profile)}\n`);
  });
}

export async function logoutApiProfile(store, name) {
  const file = profilePath(store, name);
  await withLock(`${file}.lock`, async () => {
    readApiProfile(store, name);
    fs.rmSync(file, { force: true });
  });
}

export function apiProfileStatus(store) {
  return Object.keys(API_PRESETS).map((provider) => {
    const profilePresent = Boolean(readApiProfile(store, provider));
    return {
      provider,
      profilePresent,
      credentialPresent: provider === 'ollama' ? false : profilePresent,
    };
  });
}

export async function promptApiProfile(
  store,
  name,
  { input = process.stdin, output = process.stdout } = {},
) {
  profilePath(store, name);
  assert(
    input.isTTY && output.isTTY && input.setRawMode,
    name === 'ollama'
      ? 'Local model setup requires an interactive terminal.'
      : 'API-key login requires an interactive terminal.',
  );
  const ask = (prompt, options) =>
    readTerminalLine({
      input,
      output,
      prompt,
      hidden: false,
      cancelError: 'Login cancelled.',
      ...options,
    });
  const presetUrl = API_PRESETS[name].url;
  const url =
    name === 'custom'
      ? await ask('API base URL (HTTPS, public host, /v1 path): ')
      : await ask(
          `${name === 'ollama' ? 'Local Ollama /v1 URL on this agent host' : 'API URL'} [${presetUrl}]: `,
          { defaultValue: presetUrl },
        );
  if (name === 'ollama') validateOllamaBaseUrl(url);
  let models;
  if (name === 'custom' || name === 'ollama') {
    output.write(
      `${name === 'ollama' ? 'Ollama models' : 'Custom endpoints'} must support OpenAI Chat Completions, streaming, and tool calls. No connection test or model discovery request is made.\n`,
    );
    output.write(
      name === 'ollama'
        ? 'No API key or connection/model test is used. Enter installed Ollama model tags and the ACTUAL configured context (num_ctx) / output limits, not an assumed catalogue maximum.\n'
        : 'Enter verified model IDs; provide published context/output limits and model capabilities.\n',
    );
    const toolSupport =
      (
        await ask('Endpoint and these models support function/tool calls? [y/N]: ')
      ).toLowerCase() === 'y';
    assert(toolSupport, 'Custom API profiles require verified tool/function-call support.');
    const ids = (await ask('Model IDs (comma-separated): '))
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean);
    models = [];
    for (const id of ids) {
      const contextWindow = Number(await ask(`${id} context window (tokens): `));
      const maxTokens = Number(await ask(`${id} max output tokens: `));
      const images = (await ask(`${id} accepts image input? [y/N]: `)).toLowerCase() === 'y';
      const reasoning = (await ask(`${id} is a reasoning model? [y/N]: `)).toLowerCase() === 'y';
      models.push({ id, contextWindow, maxTokens, images, reasoning });
    }
  }
  const key =
    name === 'ollama'
      ? undefined
      : (await ask('API key (hidden): ', { hidden: true, maxBytes: 4096 })).trim();
  await saveApiProfile(store, name, url, key, models);
}
